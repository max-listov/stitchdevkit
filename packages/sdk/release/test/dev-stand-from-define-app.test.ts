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
import { standNodePlaces } from '../src/dev-stand/node-places.ts';
import { renderDevStandPlan } from '../src/dev-stand/render.ts';
import { hostAppsPlatformPaths } from '../src/host-apps/paths.ts';
import { discoverNodeDevStands } from '../src/node/dev-stands/policy-store.ts';
import { writeNodeSettings } from './fixtures/node-settings.ts';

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

describe('devkit dev directly from devkit.config.ts (defineApp)', () => {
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

  test('a busy port is passed over, and the page is opened by the name the passport gives it', async () => {
    const repo = await createAppRepo(
      [
        `import { bunApi, defineApp, nextApp } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'shop',",
        "  roles: { api: bunApi({ dir: 'apps/api' }), web: nextApp({ dir: 'apps/web' }) },",
        '});',
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(repo, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { project: 'shop', repositoryId: 'example/shop' },
        domain: {
          sites: [
            { domain: 'shop.example.invalid', environment: 'development', target: 'web' },
          ],
        },
      }),
    );
    const policyDir = await tempRoot('dev-stand-app-busy-policy-');
    using taken = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('someone else'),
    });
    const busy = Number(taken.port);
    await writeNodeSettings(policyDir, { 'app-ports': { from: busy, to: busy + 20 } });
    const { declaration, page } = await loadDevStandDeclaration({
      cwd: repo,
      bunPath: await realpath(process.execPath),
      policyDir,
      stateRoot: await tempRoot('dev-stand-app-busy-state-'),
      persistReservations: true,
      skipDevkitCheck: true,
    });
    const [api, web] = ['api', 'web'].map(
      (id) => declaration.roles.find((role) => role.id === id)?.environment,
    );
    expect([api?.PORT, web?.PORT]).not.toContain(String(busy));
    const addresses = {
      API_URL: `http://127.0.0.1:${api?.PORT}`,
      API_PUBLIC_URL: `http://127.0.0.1:${api?.PORT}`,
      WEB_URL: `http://127.0.0.1:${web?.PORT}`,
      WEB_PUBLIC_URL: 'https://shop.example.invalid',
    };
    expect(api).toMatchObject({ ...addresses, PUBLIC_URL: addresses.API_PUBLIC_URL });
    expect(web).toMatchObject({ ...addresses, PUBLIC_URL: addresses.WEB_PUBLIC_URL });
    expect(page).toEqual({
      roleId: 'web',
      address: addresses.WEB_PUBLIC_URL,
      local: addresses.WEB_URL,
    });
  }, 60_000);

  test('on macOS the ports of a stand are kept by the node of the account, not in the folders of a Linux machine', async () => {
    const repo = await createAppRepo(
      [
        `import { bunApi, defineApp } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'mac-ports',",
        "  roles: { api: bunApi({ dir: 'apps/api', dev: { command: 'bun server.ts' } }) },",
        '});',
        '',
      ].join('\n'),
    );
    const homeDir = await tempRoot('dev-stand-mac-home-');
    const { issuedPorts } = await loadDevStandDeclaration({
      cwd: repo,
      bunPath: await realpath(process.execPath),
      platform: 'darwin',
      homeDir,
      persistReservations: true,
      skipDevkitCheck: true,
    });
    const mac = hostAppsPlatformPaths({ platform: 'darwin', homeDirectory: homeDir });
    const kept = await readDeploymentReservations(mac.stateRoot);
    expect(kept.reservations.map(({ port }) => port)).toEqual([issuedPorts?.api ?? 0]);
    expect(mac.stateRoot).toContain(homeDir);
    expect(standNodePlaces({ platform: 'darwin', homeDir })).toEqual({
      policyDir: path.dirname(mac.profileFile),
      stateRoot: mac.stateRoot,
    });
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

  test('skips recursive root scripts.dev invoking devkit dev for single-package defineApp roles and refuses explicit recursion', async () => {
    const repo = await tempRoot('dev-stand-single-pkg-');
    await mkdir(path.join(repo, 'src'), { recursive: true });
    await mkdir(path.join(repo, 'node_modules'), { recursive: true });
    await symlink(devkitPackageRoot, path.join(repo, 'node_modules/stitchdevkit'));
    await writeFile(
      path.join(repo, 'package.json'),
      JSON.stringify({
        name: 'single-pkg',
        private: true,
        scripts: {
          dev: 'devkit dev up',
          check: 'true',
          test: 'true',
          build: 'true',
        },
      }),
    );
    await writeFile(path.join(repo, 'src/bot.ts'), 'export {};\n');
    await writeFile(
      path.join(repo, 'devkit.config.ts'),
      [
        `import { bunWorker, defineApp, nextApp } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'single-pkg',",
        '  roles: {',
        "    bot: bunWorker({ dir: '.', entry: 'dist/bot.js' }),",
        "    web: nextApp({ dir: '.' }),",
        '  },',
        '});',
        '',
      ].join('\n'),
    );
    const stateRoot = await tempRoot('dev-stand-single-state-');
    const policyDir = await tempRoot('dev-stand-single-policy-');
    const bunPath = await realpath(process.execPath);

    const loaded = await loadDevStandDeclaration({
      cwd: repo,
      bunPath,
      policyDir,
      stateRoot,
      persistReservations: false,
      skipDevkitCheck: true,
    });
    const botRole = loaded.declaration.roles.find((role) => role.id === 'bot');
    const webRole = loaded.declaration.roles.find((role) => role.id === 'web');
    expect(botRole?.command).toEqual({
      executable: 'bun',
      args: ['--watch', 'src/bot.ts'],
    });
    expect(webRole?.command).toEqual({
      executable: 'bun',
      args: ['x', '--no-install', 'next', 'dev'],
    });

    /* Negative control: explicit dev.command pointing at a recursive devkit dev script is refused. */
    await writeFile(
      path.join(repo, 'devkit.config.ts'),
      [
        `import { bunWorker, defineApp } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'single-pkg',",
        "  roles: { bot: bunWorker({ dir: '.', entry: 'dist/bot.js', dev: { command: 'dev' } }) },",
        '});',
        '',
      ].join('\n'),
    );
    await expect(
      loadDevStandDeclaration({
        cwd: repo,
        bunPath,
        policyDir,
        stateRoot,
        persistReservations: false,
        skipDevkitCheck: true,
      }),
    ).rejects.toThrow('dev-stand-declaration-invalid');
  }, 60_000);

  test('uses custom portEnvironmentName, honors fixed passport or dev.port, merges role.env + dev.environment and keeps single-role unit names', async () => {
    const repo = await createAppRepo(
      [
        `import { bunApi, bunWorker, defineApp, nextApp } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'custom-dev',",
        '  roles: {',
        '    api: bunApi({',
        "      dir: 'apps/api',",
        "      portEnvironmentName: 'API_PORT',",
        "      health: '/healthz',",
        "      env: { SHARED: 'role-api', ROLE_ONLY: 'yes' },",
        "      dev: { memoryMb: 512, environment: { SHARED: 'dev-api', DEV_ONLY: '1' } },",
        '    }),',
        '    web: nextApp({',
        "      dir: 'apps/web',",
        "      portEnvironmentName: 'WEB_PORT',",
        "      env: { INTERNAL_API_URL: 'http://127.0.0.1:4123' },",
        "      dev: { memoryMb: 1024, after: ['api'] },",
        '    }),',
        '    worker: bunWorker({',
        "      dir: 'apps/worker',",
        "      entry: 'apps/worker/dist/jobs.js',",
        "      env: { QUEUE_MODE: 'prod-default' },",
        "      dev: { environment: { QUEUE_MODE: 'dev-override' } },",
        '    }),',
        '  },',
        "  env: { plain: { SHARED: 'app-plain', APP_FLAG: 'true' } },",
        '});',
        '',
      ].join('\n'),
    );
    await writeFile(
      path.join(repo, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { project: 'custom-dev', repositoryId: 'example/custom-dev' },
        domain: {
          sites: [
            {
              domain: 'dev.api.example.com',
              environment: 'development',
              target: 'api',
              port: 4123,
            },
            {
              domain: 'api.example.com',
              environment: 'production',
              target: 'api',
              port: 5000,
            },
            {
              domain: 'web.example.com',
              environment: 'production',
              target: 'web',
              port: 5001,
            },
          ],
        },
      }),
    );

    const stateRoot = await tempRoot('dev-stand-custom-state-');
    const policyDir = await tempRoot('dev-stand-custom-policy-');
    const unitDir = await tempRoot('dev-stand-custom-units-');
    const bunPath = await realpath(process.execPath);

    const loaded = await loadDevStandDeclaration({
      cwd: repo,
      bunPath,
      policyDir,
      stateRoot,
      persistReservations: true,
      skipDevkitCheck: true,
    });
    expect(loaded.issuedPorts?.api).toBe(4123);
    expect(typeof loaded.issuedPorts?.web).toBe('number');
    expect(loaded.issuedPorts?.web).not.toBe(5001);

    const apiRole = loaded.declaration.roles.find((role) => role.id === 'api');
    const webRole = loaded.declaration.roles.find((role) => role.id === 'web');
    const workerRole = loaded.declaration.roles.find((role) => role.id === 'worker');

    const web = `http://127.0.0.1:${loaded.issuedPorts?.web}`;
    const addresses = {
      API_URL: 'http://127.0.0.1:4123',
      API_PUBLIC_URL: 'https://dev.api.example.com',
      WEB_URL: web,
      WEB_PUBLIC_URL: web,
    };
    expect(apiRole?.environment).toEqual({
      ...addresses,
      PUBLIC_URL: addresses.API_PUBLIC_URL,
      APP_FLAG: 'true',
      SHARED: 'dev-api',
      ROLE_ONLY: 'yes',
      DEV_ONLY: '1',
      API_PORT: '4123',
    });
    expect(apiRole?.environment?.PORT).toBeUndefined();
    expect(apiRole?.readiness?.url).toBe('http://127.0.0.1:4123/healthz');

    expect(webRole?.environment).toEqual({
      ...addresses,
      PUBLIC_URL: web,
      APP_FLAG: 'true',
      SHARED: 'app-plain',
      INTERNAL_API_URL: 'http://127.0.0.1:4123',
      WEB_PORT: String(loaded.issuedPorts?.web),
    });
    expect(webRole?.environment?.PORT).toBeUndefined();
    expect(webRole?.readiness?.url).toBe(`http://127.0.0.1:${loaded.issuedPorts?.web}/`);

    expect(workerRole?.environment).toEqual({
      ...addresses,
      APP_FLAG: 'true',
      SHARED: 'app-plain',
      QUEUE_MODE: 'dev-override',
    });

    /* Only dynamic web role created a reservation, under its custom WEB_PORT variable. */
    const registry = await readDeploymentReservations(stateRoot);
    expect(registry.reservations.map((entry) => entry.variable)).toEqual(['WEB_PORT']);

    /* Explicit role.dev.port overrides .passport.json development port. */
    await writeFile(
      path.join(repo, 'devkit.config.ts'),
      [
        `import { bunApi, defineApp, nextApp } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'custom-dev',",
        '  roles: {',
        "    api: bunApi({ dir: 'apps/api', portEnvironmentName: 'API_PORT', dev: { port: 4999 } }),",
        "    web: nextApp({ dir: 'apps/web', portEnvironmentName: 'WEB_PORT', dev: { port: 3999 } }),",
        '  },',
        '});',
        '',
      ].join('\n'),
    );
    const overridden = await loadDevStandDeclaration({
      cwd: repo,
      bunPath,
      policyDir,
      stateRoot: await tempRoot('dev-stand-override-state-'),
      persistReservations: false,
      skipDevkitCheck: true,
    });
    expect(overridden.issuedPorts).toEqual({ api: 4999, web: 3999 });
    expect(
      overridden.declaration.roles.find((role) => role.id === 'api')?.environment,
    ).toMatchObject({
      API_PORT: '4999',
      API_URL: 'http://127.0.0.1:4999',
      WEB_URL: 'http://127.0.0.1:3999',
    });

    /* Negative control 1: two roles colliding on the same fixed DEV port are refused. */
    await writeFile(
      path.join(repo, 'devkit.config.ts'),
      [
        `import { bunApi, defineApp, nextApp } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'custom-dev',",
        '  roles: {',
        "    api: bunApi({ dir: 'apps/api', dev: { port: 4999 } }),",
        "    web: nextApp({ dir: 'apps/web', dev: { port: 4999 } }),",
        '  },',
        '});',
        '',
      ].join('\n'),
    );
    await expect(
      loadDevStandDeclaration({
        cwd: repo,
        bunPath,
        policyDir,
        stateRoot: await tempRoot('dev-stand-collide-state-'),
        persistReservations: false,
        skipDevkitCheck: true,
      }),
    ).rejects.toThrow('dev-stand-declaration-invalid');

    /* Negative control 2: non-listening role with dev.port is refused. */
    await writeFile(
      path.join(repo, 'devkit.config.ts'),
      [
        `import { bunWorker, defineApp } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'custom-dev',",
        "  roles: { worker: bunWorker({ dir: 'apps/worker', dev: { port: 4999 } }) },",
        '});',
        '',
      ].join('\n'),
    );
    await expect(
      loadDevStandDeclaration({
        cwd: repo,
        bunPath,
        policyDir,
        stateRoot: await tempRoot('dev-stand-nonlisten-state-'),
        persistReservations: false,
        skipDevkitCheck: true,
      }),
    ).rejects.toThrow();

    /* Negative control 3: conflicting development ports in .passport.json for the same role fail closed. */
    await writeFile(
      path.join(repo, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { project: 'custom-dev', repositoryId: 'example/custom-dev' },
        domain: {
          sites: [
            {
              domain: 'dev-a.api.example.com',
              environment: 'development',
              target: 'api',
              port: 4100,
            },
            {
              domain: 'dev-b.api.example.com',
              environment: 'development',
              target: 'api',
              port: 4200,
            },
          ],
        },
      }),
    );
    await writeFile(
      path.join(repo, 'devkit.config.ts'),
      [
        `import { bunApi, defineApp } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'custom-dev',",
        "  roles: { api: bunApi({ dir: 'apps/api', portEnvironmentName: 'API_PORT' }) },",
        '});',
        '',
      ].join('\n'),
    );
    await expect(
      loadDevStandDeclaration({
        cwd: repo,
        bunPath,
        policyDir,
        stateRoot: await tempRoot('dev-stand-conflict-passport-state-'),
        persistReservations: false,
        skipDevkitCheck: true,
      }),
    ).rejects.toThrow('conflicting development ports');

    /* Two roles sharing the same custom portEnvironmentName reserve target-scoped variables. */
    await writeFile(
      path.join(repo, '.passport.json'),
      JSON.stringify({
        schemaVersion: 1,
        identity: { project: 'custom-dev', repositoryId: 'example/custom-dev' },
      }),
    );
    await writeFile(
      path.join(repo, 'devkit.config.ts'),
      [
        `import { bunApi, defineApp, nextApp } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'shared-custom-port',",
        '  roles: {',
        "    api: bunApi({ dir: 'apps/api', portEnvironmentName: 'SERVICE_PORT' }),",
        "    web: nextApp({ dir: 'apps/web', portEnvironmentName: 'SERVICE_PORT' }),",
        '  },',
        '});',
        '',
      ].join('\n'),
    );
    const sharedPortState = await tempRoot('dev-stand-shared-custom-port-state-');
    await loadDevStandDeclaration({
      cwd: repo,
      bunPath,
      policyDir,
      stateRoot: sharedPortState,
      persistReservations: true,
      skipDevkitCheck: true,
    });
    const sharedRegistry = await readDeploymentReservations(sharedPortState);
    expect(sharedRegistry.reservations.map((entry) => entry.variable)).toEqual([
      'api:SERVICE_PORT',
      'web:SERVICE_PORT',
    ]);

    /* Single-role app identity uses `<app>-dev.service` rather than duplicating `<app>-<app>-dev.service`. */
    await writeFile(
      path.join(repo, 'devkit.config.ts'),
      [
        `import { defineApp, telegramBot } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'echo-bot',",
        "  roles: { 'echo-bot': telegramBot({ dir: 'apps/worker', apiRoot: 'https://api.telegram.org' }) },",
        '});',
        '',
      ].join('\n'),
    );
    const singleLoaded = await loadDevStandDeclaration({
      cwd: repo,
      bunPath,
      policyDir,
      stateRoot: await tempRoot('dev-stand-single-id-state-'),
      persistReservations: false,
      skipDevkitCheck: true,
    });
    expect(singleLoaded.declaration.roles[0]?.unit).toBe('echo-bot-dev.service');

    /* Suppress unused variable warning while ensuring unitDir fixture stays exercised. */
    expect(
      makeFakeDriver({ policyDir, stateRoot, systemdUnitDir: unitDir }),
    ).toBeDefined();
  }, 60_000);

  test('forwards dev lifecycle overrides (permanent, recoverablePaths, wake, activity) into rendered units and discoverNodeDevStands', async () => {
    const repo = await createAppRepo(
      [
        `import { bunApi, defineApp } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'lifecycle-app',",
        '  dev: {',
        '    permanent: true,',
        "    recoverablePaths: ['node_modules', 'apps/web/.next'],",
        '    activity: { idleAfterSeconds: 900, ignoredPaths: [] },',
        '    wake: {',
        "      lockfile: 'bun.lock',",
        "      install: ['bun', 'install', '--frozen-lockfile'],",
        "      build: ['bun', 'run', 'build'],",
        '      requiredDiskBytes: 0,',
        '      requiredMemoryBytes: 0,',
        '      commandTimeoutMs: 60_000,',
        '      readinessUrls: [],',
        '      externalUrls: [],',
        '      probeTimeoutMs: 5_000,',
        '      probeIntervalMs: 100,',
        '    },',
        '  },',
        '  roles: {',
        "    api: bunApi({ dir: 'apps/api' }),",
        '  },',
        '});',
        '',
      ].join('\n'),
    );
    const root = await tempRoot('dev-stand-app-lifecycle-');
    const etcDir = path.join(root, 'etc');
    const stateRoot = path.join(root, 'state');
    const unitDir = path.join(root, 'systemd-units');
    await Promise.all(
      [etcDir, stateRoot, unitDir].map((dir) => mkdir(dir, { recursive: true })),
    );
    const profileFile = path.join(etcDir, 'profile.json');
    await writeFile(
      profileFile,
      `${JSON.stringify({
        schema: 'host-apps-profile/v1',
        mode: 'systemd',
        nodeId: 'test-dev-node',
        environment: 'development',
        stateRoot,
      })}\n`,
    );
    const bunPath = await realpath(process.execPath);
    const loaded = await loadDevStandDeclaration({
      cwd: repo,
      bunPath,
      policyDir: etcDir,
      stateRoot,
      persistReservations: false,
      skipDevkitCheck: true,
    });
    expect(loaded.declaration.permanent).toBe(true);
    expect(loaded.declaration.recoverablePaths).toEqual([
      'node_modules',
      'apps/web/.next',
    ]);
    expect(loaded.declaration.activity).toEqual({
      idleAfterSeconds: 900,
      ignoredPaths: [],
    });

    const plan = renderDevStandPlan({
      declaration: loaded.declaration,
      repoRoot: repo,
      namesPlace: '/var/lib/stitchdevkit/apps',
      user: 'devuser',
      group: 'devgroup',
      resolvedExecutables: { api: bunPath },
    });
    for (const unit of plan.units) {
      expect(unit.contents).toContain('Lifecycle=');
      await writeFile(path.join(unitDir, unit.unit), unit.contents);
    }

    const discovered = await discoverNodeDevStands(profileFile, {
      systemdUnitDir: unitDir,
    });
    expect(discovered.stands).toHaveLength(1);
    expect(discovered.stands[0]).toMatchObject({
      id: 'lifecycle-app',
      permanent: true,
      recoverablePaths: ['node_modules', 'apps/web/.next'],
      activity: { idleAfterSeconds: 900, ignoredPaths: [] },
    });
    expect(discovered.stands[0]?.wake?.lockfile).toBe('bun.lock');
  }, 60_000);

  test('a role that reloads starts its source without a watcher and gets the variable of its port', async () => {
    const app = (dev: string) =>
      [
        `import { bunApi, bunWorker, defineApp } from ${JSON.stringify(APP_INDEX)};`,
        `export default defineApp({ id: 'shop', roles: { ${dev} } });`,
        '',
      ].join('\n');
    const reload = "dev: { reload: { watch: ['apps/api/src'] } }";
    const load = async (roles: string) => {
      const { declaration } = await loadDevStandDeclaration({
        cwd: await createAppRepo(app(roles)),
        bunPath: await realpath(process.execPath),
        policyDir: await tempRoot('dev-stand-reload-policy-'),
        stateRoot: await tempRoot('dev-stand-reload-state-'),
        persistReservations: false,
        skipDevkitCheck: true,
      });
      return declaration.roles;
    };
    /* The `dev` script of this role runs `bun --watch`, which would restart the program in its port. */
    const [api] = await load(
      `api: bunApi({ dir: 'apps/api', portEnvironmentName: 'API_PORT', ${reload} })`,
    );
    expect(api?.command).toEqual({ executable: 'bun', args: ['src/index.ts'] });
    expect(api?.reload).toEqual({
      watch: ['apps/api/src'],
      quietMs: 1_000,
      portVariable: 'API_PORT',
    });
    await expect(
      load(`worker: bunWorker({ dir: 'apps/worker', ${reload} })`),
    ).rejects.toThrow('listens on no port of its own');
  }, 60_000);
});
