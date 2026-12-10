import { describe, expect, test } from 'bun:test';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import { LOCAL_API_VERSION } from '@stitchwire/client/contracts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../src/contract/observation.ts';
import { registerHostAppsDeployment } from '../src/host-apps/catalog.ts';
import { hostAppsStateRevision } from '../src/host-apps/conditional-read.ts';
import {
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from '../src/host-apps/contract.ts';
import type {
  HostAppsDriver,
  HostAppsSystemdObservation,
} from '../src/host-apps/driver-contract.ts';
import { createHostAppsOperator } from '../src/host-apps/operator.ts';
import {
  NODE_OBSERVATION_INGRESS_PATH,
  NODE_OBSERVATION_REVISION,
  NODE_OBSERVATION_SERVICE,
} from '../src/node/observation/policy.ts';
import { createNodeObservationWireDelivery } from '../src/node/observation/wire-client.ts';
import { nodeReadRequest } from '../src/node/read/read-only-client.ts';
import { readCompatibleResidentNodeResponse } from '../src/node/read/read-only-contract.ts';
import { ResidentNodeReadResponseSchema } from '../src/node/resident/node-read-contract.ts';
import { startResidentNodeReadService } from '../src/node/resident/node-read-service.ts';
import { writeSystemdScopeFixtureManifest } from './fixtures/host-apps-presentation.ts';

const tempRoot = temporaryRoots();

const RELEASE_SHA = 'a'.repeat(40);

type UnitFixture = {
  index: number;
  unit: string;
  runtimeRoot: string;
  activeState: string;
  subState: string;
  result: string;
  pid: number;
  restarts: number;
  activeEnterUs: number;
  cpuUsageNSec: bigint;
  memoryBytes: number;
  releaseSha: string;
};

async function systemdNode() {
  const root = await tempRoot('devkit-host-apps-conditional-');
  const catalogFile = path.join(root, 'state', 'catalog.json');
  const units: UnitFixture[] = [];
  for (let index = 0; index < 12; index += 1) {
    const unit = `example-app-${index}.service`;
    const runtimeRoot = path.join(root, 'srv', `example-app-${index}`);
    const identity: ReleaseObservationIdentity = {
      schemaVersion: 1,
      projectId: `example-app-${index}`,
      deploymentId: 'primary',
      environment: 'production',
    };
    const declared = await writeSystemdScopeFixtureManifest({
      runtimeRoot,
      identity,
      releaseSha: RELEASE_SHA,
      targets: [
        {
          kind: 'systemd',
          id: 'main',
          unit,
          lifecycle: 'continuous',
          criticality: 'critical',
          probes: [],
          resourceBudget: { memoryMb: 256, cpuPercent: 100 },
          operator: {
            app: `example-app-${index}`,
            process: 'main',
            log: { kind: 'journal' },
            boot: {
              unitFragmentSha256: 'a'.repeat(64),
              executable: 'dist/server.js',
              cwd: '.',
              environmentFile: '.env',
              probe: {
                kind: 'http',
                url: 'http://127.0.0.1:4000/health',
                timeoutMs: 5_000,
              },
            },
          },
        },
      ],
    });
    await registerHostAppsDeployment({
      catalogFile,
      runtimeRoot,
      manifest: declared.manifest,
    });
    units.push({
      index,
      unit,
      runtimeRoot,
      activeState: 'active',
      subState: 'running',
      result: 'success',
      pid: 4_000 + index,
      restarts: 0,
      activeEnterUs: 100_000_000,
      cpuUsageNSec: BigInt(1_000_000_000 + index * 1_000_000),
      memoryBytes: 64 * 1_048_576 + index,
      releaseSha: RELEASE_SHA,
    });
  }

  let clock = Date.parse('2026-09-28T12:00:00.000Z');
  let uptimeSeconds = 500;
  const toObservation = (entry: UnitFixture): HostAppsSystemdObservation => ({
    unit: entry.unit,
    loadState: 'loaded',
    activeState: entry.activeState,
    subState: entry.subState,
    result: entry.result,
    pid: entry.pid,
    invocationId: `000000000000000000000000000000${String(entry.index).padStart(2, '0')}`,
    restarts: entry.restarts,
    activeEnterTimestampMonotonic: entry.activeEnterUs,
    cpuUsageNSec: entry.cpuUsageNSec,
    memoryCurrentBytes: entry.memoryBytes,
    memoryPeakBytes: entry.memoryBytes,
    memoryHighBytes: null,
    memoryLimitBytes: 256 * 1_048_576,
    memorySwapLimitBytes: 0,
    cpuQuotaPercent: 100,
    tasksCurrent: 4,
    tasksMax: 64,
    oomPolicy: 'stop',
    killMode: 'control-group',
    restart: 'on-failure',
    workingDirectory: path.join(entry.runtimeRoot, 'releases', entry.releaseSha),
    restartDelayMs: 2_000,
    startLimitIntervalMs: 10_000,
    startLimitBurst: 5,
  });

  const driver: HostAppsDriver = {
    async observe(unit) {
      const entry = units.find((candidate) => candidate.unit === unit);
      if (!entry) throw new Error(`unexpected unit ${unit}`);
      return toObservation(entry);
    },
    async restart() {},
    async journal() {
      return { status: 'ok', lines: [], cursor: '' };
    },
    async proveBoot() {
      return true;
    },
    async start() {},
    async probe() {
      return true;
    },
  };

  const operator = createHostAppsOperator({
    catalogFile,
    driver,
    now: () => new Date(clock),
    nowMs: () => clock,
    readUptimeSeconds: async () => uptimeSeconds,
  });

  return {
    root,
    catalogFile,
    units,
    operator,
    /* Thirty seconds of an idle node: every measurement moves, no state does. */
    tick() {
      clock += 30_000;
      uptimeSeconds += 30;
      for (const entry of units) {
        entry.cpuUsageNSec += 450_000_000n;
        entry.memoryBytes += 4_096;
      }
    },
    async releaseUnit(entry: UnitFixture, nextSha: string) {
      entry.releaseSha = nextSha;
      const declared = await writeSystemdScopeFixtureManifest({
        runtimeRoot: entry.runtimeRoot,
        identity: {
          schemaVersion: 1,
          projectId: `example-app-${entry.index}`,
          deploymentId: 'primary',
          environment: 'production',
        },
        releaseSha: nextSha,
        targets: [
          {
            kind: 'systemd',
            id: 'main',
            unit: entry.unit,
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 256, cpuPercent: 100 },
            operator: {
              app: `example-app-${entry.index}`,
              process: 'main',
              log: { kind: 'journal' },
              boot: {
                unitFragmentSha256: 'a'.repeat(64),
                executable: 'dist/server.js',
                cwd: '.',
                environmentFile: '.env',
                probe: {
                  kind: 'http',
                  url: 'http://127.0.0.1:4000/health',
                  timeoutMs: 5_000,
                },
              },
            },
          },
        ],
      });
      await registerHostAppsDeployment({
        catalogFile,
        runtimeRoot: entry.runtimeRoot,
        manifest: declared.manifest,
      });
    },
  };
}

function revisionOf(snapshot: HostAppsSnapshot, caller = 'reader', generation = 'g1') {
  return hostAppsStateRevision({ generation, caller, snapshot });
}

describe('the host-apps state revision', () => {
  test('stays put while only measurements and the clock move', async () => {
    const node = await systemdNode();
    const before = await node.operator.snapshot();
    node.tick();
    const after = await node.operator.snapshot();

    expect(after.capturedAt).not.toBe(before.capturedAt);
    expect(after.rows[0]?.uptimeMs).not.toBe(before.rows[0]?.uptimeMs);
    expect(after.rows[0]?.memoryCurrentBytes).not.toBe(
      before.rows[0]?.memoryCurrentBytes,
    );
    expect(after.revisionSha256).toBe(before.revisionSha256);
    expect(revisionOf(after)).toBe(revisionOf(before));
  });

  test('moves on a crash, a restart and a release, and per caller and owner', async () => {
    const node = await systemdNode();
    const baseline = revisionOf(await node.operator.snapshot());
    const target = node.units[3];
    if (!target) throw new Error('fixture has no fourth unit');

    target.activeState = 'failed';
    target.subState = 'failed';
    target.result = 'exit-code';
    target.pid = 0;
    const crashed = await node.operator.snapshot();
    expect(crashed.rows.find((row) => row.alias === 'example-app-3')?.state).toBe(
      'failed',
    );
    expect(revisionOf(crashed)).not.toBe(baseline);

    target.activeState = 'active';
    target.subState = 'running';
    target.result = 'success';
    target.pid = 5_003;
    target.restarts = 1;
    target.activeEnterUs = 160_000_000;
    const restarted = await node.operator.snapshot();
    expect(revisionOf(restarted)).not.toBe(baseline);
    expect(revisionOf(restarted)).not.toBe(revisionOf(crashed));

    await node.releaseUnit(target, 'b'.repeat(40));
    const released = await node.operator.snapshot();
    expect(revisionOf(released)).not.toBe(revisionOf(restarted));

    expect(revisionOf(released, 'another-reader')).not.toBe(revisionOf(released));
    expect(revisionOf(released, 'reader', 'g2')).not.toBe(revisionOf(released));
  });

  test("ignores an application's heartbeat and keeps what it says about its health", async () => {
    const node = await systemdNode();
    const plain = await node.operator.snapshot();
    const reported = (input: {
      at: string;
      tally: number;
      health?: string;
      epoch?: string;
    }): HostAppsSnapshot =>
      HostAppsSnapshotSchema.parse({
        ...plain,
        rows: plain.rows.map((row, index) =>
          index !== 0
            ? row
            : {
                ...row,
                application: {
                  schema: 'managed-application-runtime-projection/v1',
                  applicationId: 'example-app-0',
                  runtimeMode: 'systemd',
                  passportSha256: 'e'.repeat(64),
                  state: {
                    status: 'observed',
                    value: {
                      schema: 'managed-application-runtime-snapshot-state/v1',
                      identity: { ...row.identity },
                      applicationId: 'example-app-0',
                      releaseSha: RELEASE_SHA,
                      declarationSha256: 'f'.repeat(64),
                      reportedAt: input.at,
                      snapshot: {
                        id: 'example-app-0',
                        epoch: input.epoch ?? '00000000-0000-4000-8000-000000000001',
                        revision: input.tally,
                        lifecycle: 'ready',
                        health: input.health ?? 'healthy',
                        ready: true,
                        capturedAt: input.at,
                        changedAt: input.at,
                        admission: {
                          accepting: true,
                          accepted: input.tally,
                          completed: input.tally,
                          pending: 0,
                        },
                        resources: [],
                        restarting: [],
                      },
                    },
                  },
                },
              },
        ),
      });
    const first = revisionOf(reported({ at: '2026-09-28T12:00:01.000Z', tally: 10 }));
    expect(revisionOf(reported({ at: '2026-09-28T12:00:31.000Z', tally: 13 }))).toBe(
      first,
    );
    expect(
      revisionOf(
        reported({ at: '2026-09-28T12:00:31.000Z', tally: 13, health: 'degraded' }),
      ),
    ).not.toBe(first);
    expect(
      revisionOf(
        reported({
          at: '2026-09-28T12:00:31.000Z',
          tally: 0,
          epoch: '00000000-0000-4000-8000-000000000002',
        }),
      ),
    ).not.toBe(first);
  });
});

async function post(
  socketPath: string,
  body: unknown,
): Promise<{ bytes: number; body: unknown }> {
  const raw = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path: NODE_OBSERVATION_INGRESS_PATH,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(raw),
        },
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.once('error', reject);
        response.once('end', () => {
          const bytes = Buffer.concat(chunks);
          resolve({ bytes: bytes.byteLength, body: JSON.parse(bytes.toString('utf8')) });
        });
      },
    );
    request.once('error', reject);
    request.end(raw);
  });
}

function snapshotRead(knownRevision?: string | null, caller = 'reader') {
  const requestId = crypto.randomUUID();
  return {
    v: 1,
    id: crypto.randomUUID(),
    caller,
    service: NODE_OBSERVATION_SERVICE,
    revision: NODE_OBSERVATION_REVISION,
    operation: 'host-apps-snapshot',
    payload: JSON.stringify({
      requestId,
      snapshotSchema: 'host-apps-snapshot/v3',
      ...(knownRevision === undefined ? {} : { knownRevision }),
    }),
  };
}

function conditionalResult(body: unknown) {
  const response = ResidentNodeReadResponseSchema.parse(body);
  if (
    response.status !== 'ok' ||
    response.operation !== 'host-apps-snapshot' ||
    response.result.schema !== 'host-apps-conditional-read/v1'
  )
    throw new Error('no conditional host-apps answer');
  return response.result;
}

describe('conditional host-apps reads through the owner service', () => {
  test('answers an idle node in a few hundred bytes and a crash in the next read', async () => {
    const node = await systemdNode();
    const unused = async () => {
      throw new Error('not read in this test');
    };
    const handlers = {
      snapshot: () => node.operator.snapshot(),
      failures: unused,
      targets: unused,
      observations: unused,
      plane: unused,
      ports: unused,
      routes: unused,
      databases: unused,
      publications: unused,
      receipt: unused,
      log: unused,
    };
    const service = await startResidentNodeReadService({
      socketPath: path.join(node.root, 'resident.sock'),
      httpSocketPath: path.join(node.root, 'observation.sock'),
      handlers,
    });
    let baseline = '';
    try {
      /* A reader that names no version is a reader before 0.310.0: it is answered in v2. */
      const legacy = await post(service.httpSocketPath, {
        ...snapshotRead(),
        payload: JSON.stringify({ requestId: crypto.randomUUID() }),
      });
      expect(legacy.body).toMatchObject({
        status: 'ok',
        result: { schema: 'host-apps-snapshot/v2', outcome: 'ok' },
      });
      const declared = await post(service.httpSocketPath, snapshotRead());
      expect(declared.body).toMatchObject({
        status: 'ok',
        result: { schema: 'host-apps-snapshot/v3', outcome: 'ok' },
      });

      const first = await post(service.httpSocketPath, snapshotRead(null));
      const full = conditionalResult(first.body);
      if (full.status !== 'full') throw new Error('the baseline read was not full');
      expect(full.snapshot.rows).toHaveLength(12);
      baseline = full.revision;

      node.tick();
      const idle = await post(service.httpSocketPath, snapshotRead(baseline));
      expect(conditionalResult(idle.body)).toMatchObject({
        status: 'unchanged',
        revision: baseline,
      });
      expect(idle.bytes).toBeLessThanOrEqual(500);
      expect(first.bytes).toBeGreaterThan(idle.bytes * 10);

      /* Asking with null is how a watched node gets its live figures every time. */
      const watched = conditionalResult(
        (await post(service.httpSocketPath, snapshotRead(null))).body,
      );
      if (watched.status !== 'full') throw new Error('a null baseline was not full');
      expect(watched.revision).toBe(baseline);
      expect(watched.snapshot.rows[0]?.memoryCurrentBytes).toBeGreaterThan(
        full.snapshot.rows[0]?.memoryCurrentBytes ?? 0,
      );

      const crashed = node.units[5];
      if (!crashed) throw new Error('fixture has no sixth unit');
      crashed.activeState = 'failed';
      crashed.subState = 'failed';
      crashed.result = 'exit-code';
      crashed.pid = 0;
      const afterCrash = conditionalResult(
        (await post(service.httpSocketPath, snapshotRead(baseline))).body,
      );
      if (afterCrash.status !== 'full') throw new Error('a crash was answered unchanged');
      expect(afterCrash.revision).not.toBe(baseline);
      expect(
        afterCrash.snapshot.rows.find((row) => row.alias === 'example-app-5')?.state,
      ).toBe('failed');
      crashed.activeState = 'active';
      crashed.subState = 'running';
      crashed.result = 'success';
      crashed.pid = 4_005;

      const otherCaller = conditionalResult(
        (await post(service.httpSocketPath, snapshotRead(baseline, 'another-reader')))
          .body,
      );
      expect(otherCaller.status).toBe('full');
    } finally {
      await service.close();
    }

    const restarted = await startResidentNodeReadService({
      socketPath: path.join(node.root, 'resident-restarted.sock'),
      httpSocketPath: path.join(node.root, 'observation-restarted.sock'),
      handlers,
    });
    try {
      const recovered = conditionalResult(
        (await post(restarted.httpSocketPath, snapshotRead(baseline))).body,
      );
      expect(recovered.status).toBe('full');
    } finally {
      await restarted.close();
    }
  });
});

describe('a consumer reads the conditional answer', () => {
  const revision = 'c'.repeat(64);
  const observedAt = '2026-09-28T12:00:30.000Z';
  const envelope = (result: unknown) => ({
    schema: 'resident-node-read-response/v1',
    requestId: crypto.randomUUID(),
    status: 'ok',
    operation: 'host-apps-snapshot',
    result,
  });
  const snapshot = {
    schema: 'host-apps-snapshot/v3',
    catalogRevision: 0,
    revisionSha256: 'd'.repeat(64),
    capturedAt: observedAt,
    outcome: 'ok',
    rows: [],
    errors: [],
  };

  test('accepts both answers and checks the snapshot a full one carries', () => {
    expect(
      readCompatibleResidentNodeResponse(
        envelope({
          schema: 'host-apps-conditional-read/v1',
          status: 'unchanged',
          revision,
          observedAt,
        }),
      ),
    ).toMatchObject({ status: 'supported' });
    expect(
      readCompatibleResidentNodeResponse(
        envelope({
          schema: 'host-apps-conditional-read/v1',
          status: 'full',
          revision,
          observedAt,
          snapshot,
        }),
      ),
    ).toMatchObject({ status: 'supported' });
    expect(
      readCompatibleResidentNodeResponse(
        envelope({
          schema: 'host-apps-conditional-read/v1',
          status: 'full',
          revision,
          observedAt,
          snapshot: { ...snapshot, outcome: 'paused' },
        }),
      ),
    ).toMatchObject({
      status: 'unknown-domain-value',
      field: 'result.snapshot.outcome',
      value: 'paused',
    });
    expect(
      readCompatibleResidentNodeResponse(
        envelope({
          schema: 'host-apps-conditional-read/v1',
          status: 'full',
          revision,
          observedAt,
        }),
      ),
    ).toMatchObject({ status: 'malformed' });
  });

  test('the descriptor client carries the baseline to the node', async () => {
    let payload = '';
    const request = nodeReadRequest({
      operation: 'host-apps-snapshot',
      knownRevision: revision,
    });
    const response = await createNodeObservationWireDelivery({
      client: {
        invokeService: async (call) => {
          payload = call.payload;
          return {
            v: LOCAL_API_VERSION,
            traceId: call.traceId ?? crypto.randomUUID(),
            outcome: {
              status: 'response',
              delivery: 'received',
              httpStatus: 200,
              payload: JSON.stringify({
                ...envelope({
                  schema: 'host-apps-conditional-read/v1',
                  status: 'unchanged',
                  revision,
                  observedAt,
                }),
                requestId: request.requestId,
              }),
            },
          };
        },
        stream: () => {
          throw new Error('unary contract must not open a stream');
        },
      },
      target: 'prod',
    })(request, { signal: new AbortController().signal });

    expect(response).toMatchObject({
      status: 'ok',
      operation: 'host-apps-snapshot',
      result: { status: 'unchanged', revision },
    });
    expect(JSON.parse(payload)).toEqual({
      requestId: request.requestId,
      knownRevision: revision,
      acceptGzip: true,
      snapshotSchema: 'host-apps-snapshot/v3',
    });
  });
});
