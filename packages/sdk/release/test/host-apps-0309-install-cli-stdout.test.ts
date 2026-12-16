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

async function seedLegacyHostFixture(targetRoot: string) {
  const paths = hostAppsPlatformPaths({ platform: 'linux', targetRoot });
  await mkdir(path.dirname(paths.profileFile), { recursive: true });
  await mkdir(paths.stateRoot, { recursive: true });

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
      },
      null,
      2,
    )}\n`,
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

describe('devkit-apps-install stdout single-JSON-DTO protocol during profile migrations', () => {
  test('emits only one valid JSON receipt on stdout on success and sends all migration diagnostics to stderr', async () => {
    const targetRoot = await tempRoot.shortRoot('ip-ok-');
    await seedLegacyHostFixture(targetRoot);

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
  });

  test('emits only one valid terminal failure JSON DTO on stdout on post-switch failure/rollback and keeps diagnostics on stderr', async () => {
    const targetRoot = await tempRoot.shortRoot('ip-err-');
    await seedLegacyHostFixture(targetRoot);

    const result = await spawnInstallProtocolSubprocess({
      targetRoot,
      failAfterSwitch: true,
    });
    expect(result.exitCode).toBe(1);

    const terminal = NodeUpdateFailedInstallSchema.parse(JSON.parse(result.stdout));
    expect(terminal.status).toBe('failed');
    expect(result.stdout).not.toContain('→ ');

    expect(result.stderr).toContain('section "nodeWorkerCaller" dropped');
    expect(result.stderr).toContain('simulated post-switch systemd failure');
  });
});
