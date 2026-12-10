import { describe, expect, test } from 'bun:test';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { readDeploymentReservations } from '../src/deployment/reservation-registry.ts';
import { runDevkitDev } from '../src/dev-stand/bin.ts';
import { loadDevStandDeclaration } from '../src/dev-stand/discover.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
} from '../src/dev-stand/host-driver.ts';

const tempRoot = temporaryRoots();
const APP_INDEX = path.resolve(import.meta.dir, '../src/app/index.ts');

async function createAppRepo(configSource: string, options?: { withDotEnv?: boolean }) {
  const repo = await tempRoot('dev-stand-from-app-');
  await mkdir(path.join(repo, 'apps/api/src'), { recursive: true });
  await mkdir(path.join(repo, 'apps/web'), { recursive: true });
  await mkdir(path.join(repo, 'apps/worker/src'), { recursive: true });
  await mkdir(path.join(repo, 'node_modules'), { recursive: true });
  await symlink(devkitPackageRoot, path.join(repo, 'node_modules/stitchdevkit'));
  await writeFile(
    path.join(repo, 'package.json'),
    JSON.stringify({
      name: 'shop',
      private: true,
      scripts: { check: 'true', test: 'true' },
    }),
  );
  await writeFile(
    path.join(repo, 'apps/api/package.json'),
    JSON.stringify({
      name: '@shop/api',
      scripts: { build: 'true', dev: 'bun --watch src/index.ts' },
    }),
  );
  await writeFile(
    path.join(repo, 'apps/web/package.json'),
    JSON.stringify({ name: '@shop/web', scripts: { build: 'true' } }),
  );
  await writeFile(
    path.join(repo, 'apps/worker/package.json'),
    JSON.stringify({ name: '@shop/worker', scripts: { build: 'true' } }),
  );
  await writeFile(path.join(repo, 'apps/worker/src/jobs.ts'), 'export {};\n');
  if (options?.withDotEnv) {
    await writeFile(path.join(repo, '.env'), 'SAMPLE_KEY=1\n');
  }
  await writeFile(path.join(repo, 'devkit.config.ts'), configSource);
  return repo;
}

function makeFakeDriver(input: {
  policyDir: string;
  stateRoot: string;
  systemdUnitDir: string;
}): DevStandHostDriver {
  return createDefaultDevStandHostDriver({
    platform: 'linux',
    policyDir: input.policyDir,
    stateRoot: input.stateRoot,
    systemdUnitDir: input.systemdUnitDir,
    effectiveUid: () => 0,
    repoOwnerUid: async () => 0,
    lookupPasswd: async () => ({ name: 'root', uid: 0, gid: 0 }),
    lookupGroup: async () => ({ name: 'root', gid: 0 }),
    runSystemctl: async () => ({
      argv: ['systemctl'],
      exitCode: 0,
      signal: null,
      durationMs: 1,
      stdout: new Uint8Array(),
      stderr: new Uint8Array(),
      stdoutTruncated: false,
      stderrTruncated: false,
      descendantsStopped: false,
    }),
    showUnits: async (units) =>
      new Map(
        units.map((unit) => [
          unit,
          {
            unit,
            loadState: 'not-found',
            activeState: 'inactive',
            subState: 'dead',
            fragmentPath: '',
            mainPid: null,
            memoryCurrentBytes: null,
          },
        ]),
      ),
  });
}

describe('devkit-dev directly from devkit.config.ts (defineApp)', () => {
  test('derives roles, dev commands, dependencies, memoryMb, development ports and readiness without devkit.dev.ts', async () => {
    const repo = await createAppRepo(
      [
        `import { bunApi, bunWorker, defineApp, nextApp } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'shop',",
        '  roles: {',
        '    api: bunApi({',
        "      dir: 'apps/api',",
        "      health: { path: '/healthz', json: { ok: true } },",
        '      probes: [{ id: "custom", phase: "post-activation", verify: async () => undefined }],',
        '      dev: { memoryMb: 512 },',
        '    }),',
        '    web: nextApp({',
        "      dir: 'apps/web',",
        "      dev: { memoryMb: 1536, after: ['api'] },",
        '    }),',
        '    worker: bunWorker({',
        "      dir: 'apps/worker',",
        "      entry: 'apps/worker/dist/jobs.js',",
        "      dev: { memoryMb: 256, after: ['api'] },",
        '    }),',
        '  },',
        "  env: { plain: { LOG_LEVEL: 'debug' } },",
        '});',
        '',
      ].join('\n'),
      { withDotEnv: true },
    );
    const stateRoot = await tempRoot('dev-stand-app-state-');
    const policyDir = await tempRoot('dev-stand-app-policy-');
    const unitDir = await tempRoot('dev-stand-app-units-');
    const bunPath = await realpath(process.execPath);

    /* Read-only explain previews ports and readiness without persisting reservations on disk. */
    const loadedPreview = await loadDevStandDeclaration({
      cwd: repo,
      bunPath,
      policyDir,
      stateRoot,
      persistReservations: false,
      skipDevkitCheck: true,
    });
    expect(loadedPreview.fromApp).toBe(true);
    expect(loadedPreview.declaration.id).toBe('shop');
    expect(loadedPreview.declaration.envFile).toBe('.env');
    expect((await readDeploymentReservations(stateRoot)).reservations).toEqual([]);

    const apiRole = loadedPreview.declaration.roles.find((role) => role.id === 'api');
    const webRole = loadedPreview.declaration.roles.find((role) => role.id === 'web');
    const workerRole = loadedPreview.declaration.roles.find(
      (role) => role.id === 'worker',
    );
    expect(apiRole).toMatchObject({
      cwd: 'apps/api',
      command: { executable: 'bun', args: ['run', 'dev'] },
      memoryMb: 512,
      environment: { LOG_LEVEL: 'debug', PORT: expect.stringMatching(/^\d+$/) },
      readiness: {
        kind: 'http',
        url: `http://127.0.0.1:${apiRole?.environment?.PORT}/healthz`,
      },
    });
    expect(webRole).toMatchObject({
      cwd: 'apps/web',
      command: { executable: 'bun', args: ['x', '--no-install', 'next', 'dev'] },
      memoryMb: 1536,
      dependsOn: [{ role: 'api' }],
      environment: { LOG_LEVEL: 'debug', PORT: expect.stringMatching(/^\d+$/) },
      readiness: {
        kind: 'http',
        url: `http://127.0.0.1:${webRole?.environment?.PORT}/`,
      },
    });
    expect(apiRole?.environment?.PORT).not.toBe(webRole?.environment?.PORT);
    expect(workerRole).toMatchObject({
      cwd: 'apps/worker',
      command: { executable: 'bun', args: ['--watch', 'src/jobs.ts'] },
      memoryMb: 256,
      dependsOn: [{ role: 'api' }],
    });
    expect(workerRole?.readiness).toBeUndefined();

    /* Mutating apply persists development reservations in the node registry and keeps them stable. */
    const driver = makeFakeDriver({ policyDir, stateRoot, systemdUnitDir: unitDir });
    const output: string[] = [];
    const applyCode = await runDevkitDev({
      cwd: repo,
      args: ['apply', '--json', '--allow-root', '--bun-path', bunPath],
      driver,
      write: (line) => output.push(line),
      skipDevkitCheck: true,
    });
    expect(applyCode).toBe(0);
    const registryAfterApply = await readDeploymentReservations(stateRoot);
    expect(registryAfterApply.reservations).toHaveLength(2);
    expect(
      registryAfterApply.reservations.map((entry) => ({
        projectId: entry.identity.projectId,
        deploymentId: entry.identity.deploymentId,
        environment: entry.identity.environment,
        profile: entry.profile,
        variable: entry.variable,
      })),
    ).toEqual([
      {
        projectId: 'shop',
        deploymentId: 'dev',
        environment: 'development',
        profile: 'development',
        variable: 'api:PORT',
      },
      {
        projectId: 'shop',
        deploymentId: 'dev',
        environment: 'development',
        profile: 'development',
        variable: 'web:PORT',
      },
    ]);

    /* Removing the stand also releases its development reservations. */
    const removeCode = await runDevkitDev({
      cwd: repo,
      args: ['remove', '--json', '--bun-path', bunPath],
      driver,
      write: () => undefined,
      skipDevkitCheck: true,
    });
    expect(removeCode).toBe(0);
    expect((await readDeploymentReservations(stateRoot)).reservations).toEqual([]);
  }, 60_000);

  test('refuses shell operators in dev.command and honors explicit devkit.dev.ts precedence', async () => {
    const repo = await createAppRepo(
      [
        `import { bunApi, defineApp } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'unsafe-dev',",
        "  roles: { api: bunApi({ dir: 'apps/api', dev: { command: 'bun run dev && echo hi' } }) },",
        '});',
        '',
      ].join('\n'),
    );
    const stateRoot = await tempRoot('dev-stand-app-unsafe-state-');
    const policyDir = await tempRoot('dev-stand-app-unsafe-policy-');
    const bunPath = await realpath(process.execPath);

    await expect(
      loadDevStandDeclaration({
        cwd: repo,
        bunPath,
        policyDir,
        stateRoot,
        skipDevkitCheck: true,
      }),
    ).rejects.toThrow('dev-stand-executable-unsafe');
  }, 60_000);
});
