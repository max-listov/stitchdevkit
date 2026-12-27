import { describe, expect, spyOn, test } from 'bun:test';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitVersion } from '../../src/devkit-version.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { bunApi, bunWorker, defineApp, nextApp, prisma } from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import { runDevkitRelease } from '../src/runner/release-runner-bin.ts';

const tempRoot = temporaryRoots();
const APP_INDEX = path.resolve(import.meta.dir, '../src/app/index.ts');
const RELEASE_CLI = path.resolve(import.meta.dir, '../src/runner/release-runner-cli.ts');

async function writeJson(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, `${JSON.stringify(value, null, 2)}\n`);
}

async function runExplain(
  root: string,
  extraArgs: string[] = [],
  nodeTargetRoot?: string,
): Promise<{ output: string; exitCode: number | undefined }> {
  const realDevkitRoot = await realpath(devkitPackageRoot);
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...items: unknown[]) => {
    lines.push(items.map(String).join(' '));
  });
  const previousCode = process.exitCode;
  process.exitCode = undefined;
  try {
    await runDevkitRelease({
      cwd: root,
      program: RELEASE_CLI,
      args: ['explain', ...extraArgs],
      ...(nodeTargetRoot !== undefined ? { node: { targetRoot: nodeTargetRoot } } : {}),
      devkit: {
        verify: async () => ({
          source: 'npm',
          version: devkitVersion(),
          installedPaths: [realDevkitRoot],
        }),
      },
    });
    return { output: lines.join('\n'), exitCode: process.exitCode };
  } finally {
    process.exitCode = previousCode;
    log.mockRestore();
  }
}

describe('short declaration D4 & D5 shapes, defaults and multi-environment selection', () => {
  test('10-line bot declaration needs no runtime, budget, errors or release profile and derives safe defaults', async () => {
    const botDeclaration = [
      `import { defineApp, prisma, telegramBot } from ${JSON.stringify(APP_INDEX)};`,
      'export default defineApp({',
      "  id: 'my-bot',",
      "  branch: 'master',",
      "  roles: { bot: telegramBot({ apiRoot: 'https://api.telegram.org' }) },",
      "  env: { secret: ['BOT_TOKEN', 'DATABASE_URL'] },",
      '  migrate: prisma(),',
      "  gates: { lifecycle: 'lint' },",
      '});',
      '',
    ].join('\n');
    expect(botDeclaration.trim().split('\n')).toHaveLength(9);

    const root = await tempRoot('shape-bot-');
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(path.join(root, 'docs'), { recursive: true });
    await mkdir(path.join(root, 'prisma/migrations'), { recursive: true });
    await mkdir(path.join(root, 'node_modules'), { recursive: true });
    await symlink(devkitPackageRoot, path.join(root, 'node_modules/stitchdevkit'));
    await writeJson(path.join(root, 'package.json'), {
      name: 'my-bot',
      version: '2026.12.09.1',
      release: { kind: 'patch', audience: [], migration: '' },
      private: true,
      scripts: {
        check: 'true',
        test: 'true',
        build: 'true',
        lint: 'true',
        'db:generate': 'true',
        'db:deploy': 'true',
      },
    });
    await writeFile(path.join(root, 'bun.lock'), '{}\n');
    await writeFile(path.join(root, 'src/index.ts'), 'export {};\n');
    await writeFile(path.join(root, 'docs/notes.md'), '# Notes\n');
    await writeFile(path.join(root, 'prisma/schema.prisma'), 'datasource db {}\n');
    await writeJson(path.join(root, '.passport.json'), {
      schemaVersion: 1,
      identity: { project: 'my-bot', repositoryId: 'example/my-bot' },
    });
    await writeFile(path.join(root, 'devkit.config.ts'), botDeclaration);

    const { output } = await runExplain(root);
    const explained = JSON.parse(output);
    expect(explained.id).toBe('my-bot');
    expect(explained.nodeFacts).toMatchObject({ resolvedOn: 'node' });
    expect(explained.availabilityMeasurementNotApplicable).toContain('Non-HTTP');
    expect(explained.runtimeManifest.routes).toEqual([]);
    expect(explained.processes[0]?.logs).toEqual({
      out: 'logs/bot-out.log',
      error: 'logs/bot-error.log',
      combined: 'logs/bot.log',
    });
    expect(explained.productRelease.unit.shippingPaths).toContain('src');
    expect(explained.productRelease.unit.shippingPaths).toContain('prisma');
    expect(explained.productRelease.unit.shippingPaths).not.toContain('docs');
  }, 60_000);

  test('14-line API + Next monorepo needs no root build script, derives routes, node-owned logging, health.json probe and availabilityMeasurement', async () => {
    const root = await tempRoot('shape-api-next-');
    await mkdir(path.join(root, 'apps/api/src'), { recursive: true });
    await mkdir(path.join(root, 'apps/web/src'), { recursive: true });
    await writeJson(path.join(root, 'package.json'), {
      name: 'shop',
      version: '2026.12.09.1',
      private: true,
      workspaces: ['apps/*'],
      /* Intentionally NO root "build" script — per-role builds run in apps/api and apps/web! */
      scripts: { check: 'true', test: 'true' },
    });
    await writeJson(path.join(root, 'apps/api/package.json'), {
      name: '@shop/api',
      scripts: { build: 'true' },
    });
    await writeJson(path.join(root, 'apps/web/package.json'), {
      name: '@shop/web',
      scripts: { build: 'true' },
    });
    await writeFile(path.join(root, 'bun.lock'), '{}\n');
    await writeJson(path.join(root, '.passport.json'), {
      schemaVersion: 1,
      identity: { project: 'shop', repositoryId: 'example/shop' },
      domain: {
        sites: [
          { domain: 'api.example.com', environment: 'production', target: 'api' },
          { domain: 'shop.example.com', environment: 'production', target: 'web' },
          { domain: 'staging.example.com', environment: 'staging', target: 'web' },
        ],
      },
    });

    const app = defineApp({
      id: 'shop',
      roles: {
        api: bunApi({
          dir: 'apps/api',
          health: { path: '/health', json: { ok: true, 'db.ready': true } },
          dev: { memoryMb: 512 },
        }),
        web: nextApp({
          dir: 'apps/web',
          launcherArgs: ['--bun'],
          dev: { memoryMb: 1536, after: ['api'] },
        }),
      },
      env: {
        secret: ['SESSION_SECRET'],
        plain: { NEXT_PUBLIC_API_URL: 'https://api.example.com' },
      },
      state: ['data'],
    });

    const prodRelease = await expandApp(app, root, { environment: 'production' });
    expect(prodRelease.declaration.scripts.build).toBeUndefined();
    expect(prodRelease.declaration.routes).toEqual([
      {
        id: 'api',
        targetId: 'api',
        pathPrefix: '/',
        exposure: null,
        tls: { owner: 'none' },
        logging: {
          owner: 'node-owned',
          ordinary: { errorLevel: 'warn' },
          security: 'node-owned',
          optional: true,
        },
      },
      {
        id: 'web',
        targetId: 'web',
        pathPrefix: '/',
        exposure: null,
        tls: { owner: 'none' },
        logging: {
          owner: 'node-owned',
          ordinary: { errorLevel: 'warn' },
          security: 'node-owned',
          optional: true,
        },
      },
    ]);
    expect(prodRelease.project.availabilityMeasurement).toMatchObject({
      probeId: 'api-readiness',
      sampleIntervalMs: 1_000,
      preWindowMs: 2_000,
      postWindowMs: 2_000,
      timeoutMs: 120_000,
    });
    expect(prodRelease.project.processes[0]?.environment).toEqual({
      NEXT_PUBLIC_API_URL: 'https://api.example.com',
    });

    /* Verify health.json assertion inside the derived readiness probe (positive and negative control). */
    const apiProbe = prodRelease.project.probes.find(
      (probe) => probe.id === 'api-readiness',
    );
    expect(apiProbe).toBeDefined();
    if (!apiProbe) throw new Error('expected api-readiness probe');
    let payload: unknown = { ok: true, db: { ready: true } };
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch() {
        return Response.json(payload);
      },
    });
    try {
      const bindCtx = {
        processBindings: {
          'shop-api': { releaseEnvironment: { PORT: String(server.port) } },
        },
      };
      await expect(
        Reflect.apply(Reflect.get(apiProbe, 'verify'), apiProbe, [bindCtx]),
      ).resolves.toBeUndefined();
      payload = { ok: true, db: { ready: false } };
      await expect(
        Reflect.apply(Reflect.get(apiProbe, 'verify'), apiProbe, [bindCtx]),
      ).rejects.toThrow('expected db.ready=true, got false');
    } finally {
      await server.stop(true);
    }

    /* Multi-environment expansion: staging only gets its placed staging route (web). */
    const stagingRelease = await expandApp(app, root, { environment: 'staging' });
    expect(stagingRelease.project.observation).toEqual({
      enabled: true,
      deploymentId: 'primary',
      environment: 'staging',
    });
    expect(stagingRelease.declaration.routes.map((route) => route.targetId)).toEqual([
      'web',
    ]);
  });

  test('28-line API + Next + worker + Prisma resolves transitive workspace inputs, package prisma scripts, source gates and -e <env>', async () => {
    const root = await tempRoot('shape-platform-');
    await mkdir(path.join(root, 'node_modules'), { recursive: true });
    await symlink(devkitPackageRoot, path.join(root, 'node_modules/stitchdevkit'));
    await mkdir(path.join(root, 'packages/db/prisma/migrations'), { recursive: true });
    await writeFile(
      path.join(root, 'packages/db/prisma/schema.prisma'),
      'datasource db {}\n',
    );
    await writeFile(path.join(root, 'bun.lock'), '{}\n');
    await writeJson(path.join(root, 'package.json'), {
      name: 'platform',
      version: '2026.12.09.1',
      private: true,
      workspaces: ['apps/*', 'packages/*'],
      scripts: {
        check: 'true',
        test: 'true',
        lint: 'true',
        'check:schema': 'true',
      },
    });
    /* Transitive chain with a cycle: apps/api -> @platform/domain -> @platform/db -> @platform/domain */
    await writeJson(path.join(root, 'apps/api/package.json'), {
      name: '@platform/api',
      scripts: { build: 'true' },
      dependencies: { '@platform/domain': 'workspace:*' },
    });
    await writeJson(path.join(root, 'apps/web/package.json'), {
      name: '@platform/web',
      scripts: { build: 'true' },
      dependencies: { '@platform/ui': 'workspace:*' },
    });
    await writeJson(path.join(root, 'apps/worker/package.json'), {
      name: '@platform/worker',
      scripts: { build: 'true' },
      dependencies: { '@platform/db': 'workspace:*' },
    });
    await writeJson(path.join(root, 'packages/domain/package.json'), {
      name: '@platform/domain',
      dependencies: { '@platform/db': 'workspace:*' },
    });
    await writeJson(path.join(root, 'packages/db/package.json'), {
      name: '@platform/db',
      scripts: { 'db:generate': 'true', 'db:deploy': 'true' },
      dependencies: { '@platform/domain': 'workspace:*' },
    });
    await writeJson(path.join(root, 'packages/ui/package.json'), {
      name: '@platform/ui',
    });
    await writeJson(path.join(root, '.passport.json'), {
      schemaVersion: 1,
      identity: { project: 'platform', repositoryId: 'example/platform' },
      domain: {
        sites: [
          { domain: 'api.example.com', environment: 'production', target: 'api' },
          { domain: 'app.example.com', environment: 'production', target: 'web' },
          { domain: 'staging.example.com', environment: 'staging', target: 'web' },
        ],
      },
    });
    await writeFile(
      path.join(root, 'devkit.config.ts'),
      [
        `import { bunApi, bunWorker, defineApp, nextApp, prisma } from ${JSON.stringify(APP_INDEX)};`,
        'export default defineApp({',
        "  id: 'platform',",
        '  roles: {',
        '    api: bunApi({',
        "      dir: 'apps/api',",
        "      health: { path: '/health', json: { status: 'ok' } },",
        "      polls: 'telegram',",
        '      dev: { memoryMb: 1024 },',
        '    }),',
        '    web: nextApp({',
        "      dir: 'apps/web',",
        "      health: '/',",
        "      launcherArgs: ['--bun'],",
        "      dev: { memoryMb: 2048, after: ['api'] },",
        '    }),',
        '    worker: bunWorker({',
        "      dir: 'apps/worker',",
        '      stopMs: 60_000,',
        "      polls: 'telegram',",
        "      dev: { memoryMb: 512, after: ['api'] },",
        '    }),',
        '  },',
        "  env: { secret: ['DATABASE_URL', 'BOT_TOKEN'] },",
        "  migrate: prisma({ dir: 'packages/db', unsafeSqlPattern: 'DROP\\\\s+TABLE' }),",
        "  gates: { lifecycle: 'lint', source: ['check:schema'] },",
        "  inputs: { ignore: ['docs/**', 'README.md'] },",
        "  state: ['uploads'],",
        "  errors: ['FATAL', 'UnhandledPromiseRejection'],",
        "  onFailedVerification: 'rollback',",
        '});',
        '',
      ].join('\n'),
    );

    /* CLI `devkit release explain -e staging` selects staging environment cleanly! */
    const stagingExplain = await runExplain(root, ['-e', 'staging']);
    const stagingJson = JSON.parse(stagingExplain.output);
    expect(stagingJson.observation).toEqual({
      enabled: true,
      deploymentId: 'primary',
      environment: 'staging',
    });
    expect(
      stagingJson.runtimeManifest.routes.map((r: { targetId: string }) => r.targetId),
    ).toEqual(['web']);
    expect(stagingJson.commands.generate).toEqual({
      executable: 'bun',
      args: ['run', 'db:generate'],
      cwd: 'packages/db',
    });
    expect(stagingJson.database.migrate).toEqual({
      executable: 'bun',
      args: ['run', 'db:deploy'],
      cwd: 'packages/db',
    });
    expect(stagingJson.componentCommands.gates['source-check-schema']).toMatchObject({
      executable: 'bun',
      args: ['run', 'check:schema'],
      execution: 'source',
    });

    /* Verify transitive workspace inputs (api reaches domain AND db!) */
    const release = await expandApp(
      defineApp({
        id: 'platform',
        roles: {
          api: bunApi({ dir: 'apps/api' }),
          web: nextApp({ dir: 'apps/web' }),
          worker: bunWorker({ dir: 'apps/worker' }),
        },
        migrate: prisma({ dir: 'packages/db' }),
      }),
      root,
    );
    const apiRole = release.declaration.roles.find((role) => role.id === 'api');
    expect(apiRole?.inputs).toEqual([
      'apps/api/**',
      'packages/db/**',
      'packages/domain/**',
      'package.json',
      'bun.lock',
    ]);
  }, 60_000);

  test('derives databaseInputs from custom migrate.schema directory without emitting missing prisma/ or root ./** globs', async () => {
    const root = await tempRoot('shape-custom-prisma-schema-');
    await mkdir(path.join(root, 'apps/api/src'), { recursive: true });
    await mkdir(path.join(root, 'packages/db/migrations'), { recursive: true });
    await writeJson(path.join(root, 'package.json'), {
      name: 'custom-prisma',
      version: '2026.12.10.1',
      private: true,
      workspaces: ['apps/*', 'packages/*'],
      scripts: {
        check: 'true',
        test: 'true',
        'db:generate': 'true',
        'db:deploy': 'true',
      },
    });
    await writeJson(path.join(root, 'apps/api/package.json'), {
      name: '@custom/api',
      scripts: { build: 'true' },
    });
    await writeJson(path.join(root, 'packages/db/package.json'), {
      name: '@custom/db',
      scripts: { 'db:generate': 'true', 'db:deploy': 'true' },
    });
    await writeFile(path.join(root, 'packages/db/schema.prisma'), 'datasource db {}\n');
    await writeFile(path.join(root, 'schema.prisma'), 'datasource db {}\n');

    const customSubdir = await expandApp(
      defineApp({
        id: 'custom-prisma',
        roles: { api: bunApi({ dir: 'apps/api' }) },
        migrate: prisma({
          dir: 'packages/db',
          schema: 'packages/db/schema.prisma',
          config: 'packages/db/prisma.config.ts',
        }),
      }),
      root,
    );
    expect(customSubdir.declaration.databaseInputs).toEqual([
      'packages/db/**',
      'packages/db/prisma.config.ts',
    ]);
    expect(customSubdir.declaration.release?.migrations).toEqual({
      engine: 'prisma',
      root: 'packages/db/migrations',
      lockFile: 'packages/db/migrations/migration_lock.toml',
    });

    const rootSchema = await expandApp(
      defineApp({
        id: 'custom-prisma',
        roles: { api: bunApi({ dir: 'apps/api' }) },
        migrate: prisma({ schema: 'schema.prisma' }),
      }),
      root,
    );
    expect(rootSchema.declaration.databaseInputs).toEqual([
      'schema.prisma',
      'migrations/**',
    ]);
    expect(rootSchema.declaration.databaseInputs).not.toContain('./**');
    expect(rootSchema.declaration.release?.migrations).toEqual({
      engine: 'prisma',
      root: 'migrations',
      lockFile: 'migrations/migration_lock.toml',
    });
  }, 60_000);
});
