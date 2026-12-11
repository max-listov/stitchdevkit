import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { NodeUpdateFailedInstallSchema } from '../src/node/update/install-terminal.ts';

const tempRoot = temporaryRoots();
const packageRoot = path.resolve(import.meta.dir, '../..');
const installCliPath = path.resolve(import.meta.dir, '../src/host-apps/install-cli.ts');
const installModulePath = path.resolve(import.meta.dir, '../src/host-apps/install.ts');
const STAMP = '2026-12-01T10:00:00.000Z';

async function seedLegacy0309HostFixture(targetRoot: string) {
  const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await mkdir(path.join(paths.stateRoot, 'runtime-owner', 'operations', 'requests'), {
    recursive: true,
  });

  await writeFile(
    paths.profileFile,
    `${JSON.stringify(
      {
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'protocol-node',
        environment: 'production',
        stateRoot: paths.stateRoot,
        nodeWorkerCaller: { enabled: true },
        adapters: ['systemd', 'pm2'],
        pm2Command: '/usr/local/bin/pm2',
        observedScopes: {
          pm2: [{ managerScope: '/var/lib/example/.pm2', osUid: 1000 }],
        },
      },
      null,
      2,
    )}\n`,
  );

  await writeFile(
    path.join(paths.stateRoot, 'catalog.json'),
    `${JSON.stringify(
      {
        schema: 'host-apps-catalog/v1',
        revision: 7,
        deployments: [
          {
            identity: {
              schemaVersion: 1,
              projectId: 'legacy-app',
              deploymentId: 'primary',
              environment: 'production',
            },
            runtimeRoot: '/srv/legacy-app',
            releaseSha: 'a'.repeat(40),
            targets: [
              {
                id: 'bot',
                kind: 'pm2',
                processName: 'legacy-bot',
                lifecycle: 'continuous',
                criticality: 'critical',
                probes: [],
                resourceBudget: { memoryMb: 128, cpuPercent: 50 },
              },
            ],
            routes: [],
            releases: [],
            ownedSystemdTargets: [],
            registeredAt: STAMP,
          },
        ],
      },
      null,
      2,
    )}\n`,
  );

  const opId = '11111111-1111-4111-8111-111111111111';
  const reqId = '22222222-2222-4222-8222-222222222222';
  const legacyTarget = {
    kind: 'pm2',
    managerScope: '/var/lib/example/.pm2',
    osUid: 1000,
    pmId: 0,
  };
  await writeFile(
    path.join(paths.stateRoot, 'runtime-owner', 'operations', `${opId}.json`),
    `${JSON.stringify(
      {
        schema: 'runtime-operation/v1',
        operationId: opId,
        requestId: reqId,
        requestDigest: 'a'.repeat(64),
        planDigest: 'b'.repeat(64),
        definitionId: 'legacy-stack',
        definitionRevision: 1,
        definition: {
          schema: 'runtime-definition/v1',
          id: 'legacy-stack',
          revision: 1,
          label: 'Legacy Stack',
          actions: [
            {
              id: 'bot',
              target: legacyTarget,
              role: 'primary',
              ownership: 'owned',
              desired: 'running',
              readiness: { kind: 'none' },
              port: { kind: 'none' },
              envAllowlist: [],
              secretRefs: [],
              environmentBindings: [],
              endpoints: [],
            },
          ],
          edges: [],
          remoteDependencies: [],
          maxParallel: 4,
        },
        run: {
          schema: 'runtime-run/v1',
          runId: '33333333-3333-4333-8333-333333333333',
          definitionId: 'legacy-stack',
          definitionRevision: 1,
          planDigest: 'b'.repeat(64),
          resources: [
            {
              schema: 'runtime-resource/v1',
              definitionId: 'legacy-stack',
              actionId: 'bot',
              definitionRevision: 1,
              target: legacyTarget,
              desired: 'running',
              port: { kind: 'none' },
              endpoints: [],
              environmentBindings: [],
              project: null,
            },
          ],
          createdAt: STAMP,
        },
        status: 'succeeded',
        sequence: 2,
        phases: [
          {
            actionId: 'bot',
            phase: 'ready',
            acquired: true,
            identity: null,
            reason: null,
            updatedAt: STAMP,
          },
        ],
        cancelRequested: false,
        createdAt: STAMP,
        updatedAt: STAMP,
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    path.join(paths.stateRoot, 'runtime-owner', 'operations', 'requests', `${reqId}.txt`),
    `${opId}\n`,
  );
}

async function spawnInstallProtocolSubprocess(input: {
  targetRoot: string;
  failAfterSwitch: boolean;
}): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const runnerScript = `
    import { writeFile } from 'node:fs/promises';
    import { runHostAppsInstallProtocol } from ${JSON.stringify(installCliPath)};
    import { installHostApps } from ${JSON.stringify(installModulePath)};

    const exitCode = await runHostAppsInstallProtocol({
      args: [
        '--target-root',
        ${JSON.stringify(input.targetRoot)},
        '--node-id',
        'protocol-node',
        '--environment',
        'production',
      ],
      uid: 0,
      platform: 'linux',
      packageRoot: ${JSON.stringify(packageRoot)},
      install: (options) =>
        installHostApps({
          ...options,
          buildBinary: async (_source, destination) => {
            await writeFile(destination, '#!/bin/sh\\nexit 0\\n');
          },
          verifyCatalog: async () => {},
          ${
            input.failAfterSwitch
              ? `activateSystemd: true,
          systemd: {
            run: async () => {
              throw new Error('simulated post-switch systemd failure');
            },
            capture: async () => ({ exitCode: 0, stdout: '', stderr: '' }),
            readExecutable: async () => null,
          },
          verifyResident: async () => {},`
              : ''
          }
        }),
    });
    process.exit(exitCode);
  `;
  return await runProcess([process.execPath, '-e', runnerScript], packageRoot, {
    timeoutMs: 30_000,
    exact: true,
  });
}

describe('devkit-apps-install stdout single-JSON-DTO protocol during 0.309.x migrations', () => {
  test('emits only one valid JSON receipt on stdout on success and sends all migration diagnostics to stderr', async () => {
    const targetRoot = await tempRoot.shortRoot('ip-ok-');
    await seedLegacy0309HostFixture(targetRoot);

    const result = await spawnInstallProtocolSubprocess({
      targetRoot,
      failAfterSwitch: false,
    });
    expect(result.exitCode).toBe(0);

    const parsed = JSON.parse(result.stdout);
    expect(parsed.profile.nodeId).toBe('protocol-node');
    expect(parsed.profile.mode).toBe('systemd');
    expect(result.stdout).not.toContain('→ ');

    expect(result.stderr).toContain('section "nodeWorkerCaller" dropped');
    expect(result.stderr).toContain('migrated legacy 0.309.x profile');
    expect(result.stderr).toContain('pruned legacy 0.309.x pm2 entries');
    expect(result.stderr).toContain('archived 1 settled legacy pm2 operation record(s)');
  });

  test('emits only one valid terminal failure JSON DTO on stdout on post-switch failure/rollback and keeps diagnostics on stderr', async () => {
    const targetRoot = await tempRoot.shortRoot('ip-err-');
    await seedLegacy0309HostFixture(targetRoot);

    const result = await spawnInstallProtocolSubprocess({
      targetRoot,
      failAfterSwitch: true,
    });
    expect(result.exitCode).toBe(1);

    const terminal = NodeUpdateFailedInstallSchema.parse(JSON.parse(result.stdout));
    expect(terminal.status).toBe('failed');
    expect(result.stdout).not.toContain('→ ');

    expect(result.stderr).toContain('section "nodeWorkerCaller" dropped');
    expect(result.stderr).toContain('migrated legacy 0.309.x profile');
    expect(result.stderr).toContain('pruned legacy 0.309.x pm2 entries');
    expect(result.stderr).toContain('archived 1 settled legacy pm2 operation record(s)');
    expect(result.stderr).toContain('simulated post-switch systemd failure');
  });
});
