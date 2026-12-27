import { expect } from 'bun:test';
import { randomBytes } from 'node:crypto';
import { chown, mkdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import {
  HostAppsCatalogSchema,
  HostAppsSnapshotSchema,
} from '../src/host-apps/contract.ts';
import { createDefaultHostAppsDriver } from '../src/host-apps/systemd-driver.ts';
import { readNodeTargetLog } from '../src/node/logs/target-log-read.ts';
import { NODE_OBSERVATION_DESCRIPTOR } from '../src/node/observation/descriptor.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_MAX_INGRESS_BYTES,
  NODE_OBSERVATION_TIMEOUT_MS,
} from '../src/node/observation/policy.ts';
import { readNodeSnapshot } from '../src/node/read/node-contract-client.ts';
import { createNodeReadOnlyClient } from '../src/node/read/read-only-client.ts';
import { createLocalResidentNodeReadDelivery } from '../src/node/read/read-only-local.ts';
import { residentDeclaredHttp } from '../src/node/resident/declared-http.ts';
import type { ResidentNodeReadAuditRecord } from '../src/node/resident/node-read-contract.ts';
import type { ResidentNodeReadHandlers } from '../src/node/resident/node-read-dispatch.ts';
import { createDeclaredHttpServer } from '../src/node/resident/node-read-ingress.ts';
import { listenLocalReadSocket } from '../src/node/resident/node-read-local-socket.ts';
import { createResidentNodeReadProcessor } from '../src/node/resident/node-read-processor.ts';
import { createResidentSocketOwnership } from '../src/node/resident/socket-ownership.ts';
import { assembleNodeSnapshot } from '../src/node/snapshot/assemble.ts';
import { resolveAppRuntimeInfo } from '../src/node/snapshot/runtime-info.ts';

const tempRoot = temporaryRoots();
const nativeTest = testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    needs.systemd(),
    needs.command('systemd-run'),
    needs.command('systemctl'),
    needs.command('journalctl'),
  ),
);

async function cleanupProbeUnit(unit: string): Promise<void> {
  await runProcess(['systemctl', 'stop', unit], '/');
  await runProcess(['systemctl', 'reset-failed', unit], '/');
}

nativeTest(
  'observes real systemd unit ActiveEnterTimestamp, WorkingDirectory, runtime, null unavailable I/O and journald target logs',
  async () => {
    const root = await tempRoot('devkit-contract-native-');
    const workDir = path.join(root, 'work');
    await mkdir(workDir, { recursive: true });
    const suffix = randomBytes(4).toString('hex');
    const probeNoIo = `devkit-probe-noio-${suffix}.service`;
    const probeWithIo = `devkit-probe-io-${suffix}.service`;
    const marker1 = `devkit-probe-marker-one-${suffix}`;
    const marker2 = `devkit-probe-marker-two-${suffix}`;
    const driver = createDefaultHostAppsDriver();

    try {
      const bunBin = Bun.which('bun') ?? process.execPath;
      const startNoIo = await runProcess(
        [
          'systemd-run',
          `--unit=${probeNoIo}`,
          `--working-directory=${workDir}`,
          '--property=IOAccounting=no',
          '--property=MemoryAccounting=yes',
          '--property=CPUAccounting=yes',
          bunBin,
          '-e',
          `console.log(${JSON.stringify(marker1)}); console.log(${JSON.stringify(marker2)}); await Bun.sleep(60000);`,
        ],
        '/',
      );
      expect(startNoIo.exitCode).toBe(0);

      await until(async () => {
        const obs = await driver.observe(probeNoIo);
        return obs.activeState === 'active' && obs.pid !== null && obs.pid > 0;
      }, 10_000);

      const obsNoIo = await driver.observe(probeNoIo);
      expect(obsNoIo.activeState).toBe('active');
      expect(obsNoIo.activeEnteredAt).toBeString();
      expect(
        Math.abs(Date.now() - Date.parse(obsNoIo.activeEnteredAt ?? '')),
      ).toBeLessThan(60_000);
      expect(obsNoIo.workingDirectory).toBe(workDir);
      expect(obsNoIo.pid).toBeGreaterThan(0);
      /* IOAccounting=no MUST yield null (NEVER 0!). */
      expect(obsNoIo.ioReadBytes).toBeNull();
      expect(obsNoIo.ioWriteBytes).toBeNull();

      const runtime = await resolveAppRuntimeInfo({
        pid: obsNoIo.pid,
        execStartPath: obsNoIo.execStartPath,
      });
      expect(runtime.interpreter).toBe('bun');
      expect(runtime.version).toBeString();

      /* Second probe unit with IOAccounting=yes reports non-null cgroup I/O counters. */
      const startWithIo = await runProcess(
        [
          'systemd-run',
          `--unit=${probeWithIo}`,
          `--working-directory=${workDir}`,
          '--property=IOAccounting=yes',
          bunBin,
          '-e',
          'await Bun.sleep(60000);',
        ],
        '/',
      );
      expect(startWithIo.exitCode).toBe(0);
      await until(async () => {
        const obs = await driver.observe(probeWithIo);
        return obs.activeState === 'active' && obs.pid !== null && obs.pid > 0;
      }, 10_000);
      const obsWithIo = await driver.observe(probeWithIo);
      expect(typeof obsWithIo.ioReadBytes).toBe('bigint');
      expect(typeof obsWithIo.ioWriteBytes).toBe('bigint');

      /* Prove real journalctl target log cursor + foreign unit refusal. */
      const stateRoot = path.join(root, 'apps');
      await mkdir(stateRoot, { recursive: true });
      const catalogFile = path.join(stateRoot, 'catalog.json');
      await writeFile(
        catalogFile,
        `${JSON.stringify(
          HostAppsCatalogSchema.parse({
            schema: 'host-apps-catalog/v1',
            revision: 1,
            deployments: [
              {
                identity: {
                  schemaVersion: 1,
                  projectId: 'shop',
                  deploymentId: 'primary',
                  environment: 'production',
                },
                repositoryId: 'example/shop',
                releaseSha: 'a'.repeat(40),
                runtimeRoot: workDir,
                targets: [
                  {
                    id: 'probe',
                    kind: 'systemd',
                    unit: probeNoIo,
                    lifecycle: 'continuous',
                    criticality: 'critical',
                    probes: [],
                    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
                    operator: { app: 'shop', process: 'probe', log: { kind: 'journal' } },
                  },
                ],
                routes: [],
                releases: [{ releaseSha: 'a'.repeat(40), targets: [] }],
                ownedSystemdTargets: [],
                registeredAt: new Date().toISOString(),
              },
            ],
          }),
        )}\n`,
      );

      let logLines: string[] = [];
      const observed: { tailCursor: string | null } = { tailCursor: null };
      await until(async () => {
        const page = await readNodeTargetLog(
          { target: { unit: probeNoIo }, from: 'tail', limit: 20 },
          { catalogFile },
        );
        if (page.status !== 'lines') return false;
        logLines = page.lines.map((l) => l.message);
        observed.tailCursor = page.newerCursor;
        return logLines.includes(marker1) && logLines.includes(marker2);
      }, 10_000);
      expect(observed.tailCursor?.startsWith('tl1_')).toBe(true);

      const foreign = await readNodeTargetLog(
        { target: { unit: 'systemd-journald.service' }, from: 'tail', limit: 5 },
        { catalogFile },
      );
      expect(foreign.status).toBe('not-found');
    } finally {
      await cleanupProbeUnit(probeNoIo);
      await cleanupProbeUnit(probeWithIo);
    }
  },
  30_000,
);

nativeTest(
  'local read socket sets atomic 0660 group ownership and audits real SO_PEERCRED callerUid',
  async () => {
    const root = await tempRoot('devkit-peercred-native-');
    const socketDir = path.join(root, 'run');
    const socketPath = path.join(socketDir, 'node-read.sock');
    const auditRecords: ResidentNodeReadAuditRecord[] = [];
    const ownership = createResidentSocketOwnership();

    const handlers: ResidentNodeReadHandlers = {
      snapshot: async () => ({}),
      failures: async () => ({}),
      targets: async () => ({}),
      observations: async () => ({}),
      plane: async () => ({}),
      ports: async () => ({}),
      routes: async () => ({}),
      databases: async () => ({}),
      receipt: async () => ({}),
      log: async () => ({}),
      nodeSnapshot: (req) =>
        assembleNodeSnapshot(req, {
          stateRoot: root,
          catalogFile: path.join(root, 'catalog.json'),
          publicationRoot: path.join(root, 'publications'),
          devkitVersion: '0.320.0',
          readHostAppsSnapshot: async () =>
            HostAppsSnapshotSchema.parse({
              schema: 'host-apps-snapshot/v4',
              node: null,
              nodePlane: null,
              engineFreshness: null,
              catalogRevision: 0,
              revisionSha256: '0'.repeat(64),
              capturedAt: new Date().toISOString(),
              outcome: 'ok',
              rows: [],
              errors: [],
            }),
        }),
    };
    const processRequest = createResidentNodeReadProcessor({
      handlers,
      audit: async (record) => {
        auditRecords.push(record);
      },
    });
    const testGid = 4; // standard Linux `adm` group GID on Debian/Ubuntu, no host group mutation!
    const wireDir = path.join(socketDir, 'wire');
    const wireObservationSocket = path.join(wireDir, 'node-observation.sock');
    // Pre-create wireDir with overly wide group/mode to prove residentDeclaredHttp tightens it back to 0700 root:root.
    await mkdirExactMode(wireDir, { recursive: true, mode: 0o750 });
    await chown(wireDir, -1, testGid);

    const listener = await listenLocalReadSocket({
      socketPath,
      ownership,
      processRequest,
      socketGid: testGid,
    });
    const wireIngress = createDeclaredHttpServer({
      ingress: {
        path: NODE_OBSERVATION_INGRESS_PATH,
        maxBytes: NODE_OBSERVATION_MAX_INGRESS_BYTES,
        timeoutMs: NODE_OBSERVATION_TIMEOUT_MS,
        descriptor: NODE_OBSERVATION_DESCRIPTOR,
      },
      ownerHandler: async () => Response.json({ ok: true }),
    });
    const wireHttp = residentDeclaredHttp({
      ownership,
      bindings: [
        {
          ingress: wireIngress,
          file: wireObservationSocket,
          label: 'node-read-http',
          privateParent: true,
        },
      ],
    });
    await wireHttp.listen();
    try {
      const sockStat = await stat(socketPath);
      const dirStat = await stat(socketDir);
      expect(sockStat.mode & 0o777).toBe(0o660);
      expect(sockStat.gid).toBe(testGid);
      expect(dirStat.mode & 0o777).toBe(0o750);
      expect(dirStat.gid).toBe(testGid);

      // StitchWire `isPrivateUnixEndpoint` invariant for root-owned Wire owner sockets:
      // parent dir has `(mode & 0o070) === 0` (0700) and `gid === 0`, isolated from `0750 root:stitchdevkit-read`.
      const wireDirStat = await stat(wireDir);
      const wireSockStat = await stat(wireObservationSocket);
      expect(wireDirStat.mode & 0o777).toBe(0o700);
      expect(wireDirStat.mode & 0o077).toBe(0);
      expect(wireDirStat.gid).toBe(0);
      expect(wireSockStat.mode & 0o777).toBe(0o660);
      expect(wireSockStat.gid).toBe(0);

      const client = createNodeReadOnlyClient({
        delivery: createLocalResidentNodeReadDelivery({ socketPath }),
      });
      const answer = await readNodeSnapshot(client, { sections: ['node'] });
      expect(answer.status).toBe('ok');
      expect(auditRecords).toHaveLength(1);
      expect(auditRecords[0]?.operation).toBe('node-snapshot-read');
      expect(auditRecords[0]?.caller).toBeNull();
      expect(auditRecords[0]?.callerUid).toBe(process.getuid?.() ?? 0);
    } finally {
      await wireHttp.close();
      await listener.close();
    }
  },
  15_000,
);
