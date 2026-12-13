import { describe, expect, spyOn, test } from 'bun:test';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitVersion } from '../../src/devkit-version.ts';
import { operationalChecks } from '../../src/doctor-operational-checks.ts';
import { loadOnDemand } from '../../src/load-on-demand.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { releaseDeclarationOf } from '../src/app/app-module.ts';
import {
  bunApi,
  bunWorker,
  defineApp,
  nextApp,
  telegramBot,
} from '../src/app/define-app.ts';
import { expandApp } from '../src/app/expand-app.ts';
import { runDevkitRelease } from '../src/runner/release-runner-bin.ts';
import { generatedRunnerSource } from '../src/runner/release-runner-program.ts';

const tempRoot = temporaryRoots();
const RELEASE_INDEX = path.resolve(import.meta.dir, '../src/index.ts');

const SCRIPTS = {
  check: 'tsc --noEmit',
  test: 'bun test',
  build: 'bun build src/index.ts --outdir dist',
  lint: 'biome check .',
  'db:generate': 'prisma generate',
  'db:deploy': 'prisma migrate deploy',
};

/** The whole declaration of a polling bot with a database: the shape of a real one, in a dozen lines. */
const DECLARATION = [
  `import { defineApp, prisma, telegramBot } from ${JSON.stringify(RELEASE_INDEX)};`,
  'export default defineApp({',
  "  id: 'anon-bot',",
  "  branch: 'master',",
  "  runtime: { launcher: '/usr/local/bin/bun', user: 'app', group: 'app' },",
  '  budget: { memoryMb: 512, cpuPercent: 50 },',
  "  roles: { bot: telegramBot({ apiRoot: 'https://api.telegram.org' }) },",
  "  env: { secret: ['BOT_TOKEN', 'DATABASE_URL'] },",
  '  migrate: prisma(),',
  "  gates: { lifecycle: 'lint' },",
  `  errors: ['Failed to start bot', 'unhandled', ${JSON.stringify('"level":50\\b')}],`,
  '});',
  '',
].join('\n');

async function checkout(input: {
  scripts?: Record<string, string>;
  declaration?: string;
}): Promise<string> {
  const root = await tempRoot('short-declaration-');
  await mkdir(path.join(root, 'src'), { recursive: true });
  await mkdir(path.join(root, 'prisma', 'migrations'), { recursive: true });
  await mkdir(path.join(root, 'node_modules'), { recursive: true });
  await symlink(devkitPackageRoot, path.join(root, 'node_modules/stitchdevkit'));
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'anon-bot',
      version: '1.0.0',
      private: true,
      scripts: input.scripts ?? SCRIPTS,
    }),
  );
  await writeFile(path.join(root, 'bun.lock'), '{ "lockfileVersion": 1 }\n');
  await writeFile(path.join(root, 'src/index.ts'), 'export {};\n');
  await writeFile(path.join(root, 'prisma/schema.prisma'), 'datasource db {}\n');
  await writeFile(
    path.join(root, '.passport.json'),
    JSON.stringify({ identity: { repositoryId: 'example/anon-bot' } }),
  );
  await writeFile(path.join(root, 'devkit.config.ts'), input.declaration ?? DECLARATION);
  return root;
}

/** `devkit-release explain` on the checkout, through the command a consumer runs. */
async function explain(root: string): Promise<Record<string, unknown>> {
  const realDevkitRoot = await realpath(devkitPackageRoot);
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...items: unknown[]) => {
    lines.push(items.map(String).join(' '));
  });
  try {
    await runDevkitRelease({
      cwd: root,
      program: path.resolve(import.meta.dir, '../src/runner/release-runner-cli.ts'),
      args: ['explain'],
      devkit: {
        verify: async () => ({
          source: 'npm',
          version: devkitVersion(),
          installedPaths: [realDevkitRoot],
        }),
      },
    });
  } finally {
    log.mockRestore();
  }
  return JSON.parse(lines.join('\n'));
}

describe('a project is declared in a dozen lines of devkit.config.ts', () => {
  test('devkit-release explain reads the short declaration and derives the rest from the repository', async () => {
    expect(DECLARATION.trim().split('\n')).toHaveLength(12);
    const explained = await explain(await checkout({}));
    expect(explained).toMatchObject({
      id: 'anon-bot',
      branch: 'master',
      migrations: {
        engine: 'prisma',
        root: 'prisma/migrations',
        lockFile: 'prisma/migrations/migration_lock.toml',
      },
      environmentNames: { required: ['BOT_TOKEN', 'DATABASE_URL'], ports: [] },
      runtimeErrorSignals: {
        errorLog: [],
        combinedLog: ['Failed to start bot', 'unhandled', '"level":50\\b'],
      },
      commands: {
        install: { executable: 'bun', args: ['install', '--frozen-lockfile'] },
        generate: { executable: 'bun', args: ['run', 'db:generate'] },
      },
    });
    const processes = Reflect.get(explained, 'processes');
    expect(processes).toMatchObject([
      {
        executable: 'dist/index.js',
        exclusiveResource: 'telegram-polling:anon-bot-bot',
        portEnv: [],
      },
    ]);
    /* The gates are the root package's scripts, and the lifecycle script the declaration named. */
    const commands = z
      .object({
        componentCommands: z.object({
          gates: z.record(z.string(), z.object({ args: z.array(z.string()) })),
        }),
      })
      .parse(explained).componentCommands;
    const gates = Object.values(commands.gates).map((gate) => gate.args);
    expect(gates).toEqual(
      expect.arrayContaining([
        ['run', 'check'],
        ['run', 'test'],
        ['run', 'lint'],
      ]),
    );
  }, 120_000);

  /*
   * The node does not run `devkit-release`: it runs the bundle of the runner DevKit generates from
   * the declaration, which imports the module as it is and hands it to `runReleaseProjectCommand`.
   * A short declaration once reached the node unexpanded there, and every deploy of a project on
   * `devkit.config.ts` stopped with "exports none of managedApplicationRelease, staticSiteRelease
   * and releaseDeployConfig" after the local half had passed.
   */
  test('the runner generated for the node releases the short declaration as devkit-release does', async () => {
    const root = await checkout({});
    /* devkit-release refuses a checkout that keeps a runner file, so it reads the tree first. */
    const fromDevkitRelease = await explain(root);
    const runner = path.join(root, 'runner.ts');
    await writeFile(
      runner,
      generatedRunnerSource({
        entrypoint: runner,
        declaration: path.join(root, 'devkit.config.ts'),
        projectRoot: root,
      }),
    );
    const run = await runProcess(
      [process.execPath, '--no-env-file', runner, 'explain'],
      root,
    );
    expect(run.stderr).not.toContain('exports none of managedApplicationRelease');
    expect(run.exitCode).toBe(0);
    const fromRunner = JSON.parse(run.stdout);
    expect(fromRunner).toMatchObject({ id: 'anon-bot', branch: 'master' });
    expect(Reflect.get(fromRunner, 'processes')).toEqual(
      Reflect.get(fromDevkitRelease, 'processes'),
    );
  }, 120_000);

  /*
   * The node holds the bundled runner and its declaration, not the repository: expanding there
   * once read `package.json` beside the runner and every deploy of a project on `devkit.config.ts`
   * stopped with "app-package-missing: package.json is not readable" after its gates had passed.
   */
  test('the runner generated for the node expands the short declaration without the repository', async () => {
    const root = await checkout({});
    const fromDevkitRelease = await explain(root);
    const declaration = path.join(root, 'devkit.config.ts');
    /* The declaration is written by this test, so it is loaded once it exists. */
    const expanded = await releaseDeclarationOf(
      await loadOnDemand(() => import(declaration)),
      root,
    );
    expect(expanded.appTree?.files['package.json']).toContain('"db:deploy"');
    /* The runner and its declaration, and the DevKit the bundle carries; no manifest, no Git. */
    const node = await tempRoot('node-runner-');
    await writeFile(path.join(node, 'devkit.config.ts'), DECLARATION);
    await mkdir(path.join(node, 'node_modules'), { recursive: true });
    await symlink(devkitPackageRoot, path.join(node, 'node_modules/stitchdevkit'));
    const runOnNode = async (appTree: typeof expanded.appTree) => {
      const runner = path.join(node, 'runner.ts');
      await writeFile(
        runner,
        generatedRunnerSource({
          entrypoint: runner,
          declaration: path.join(node, 'devkit.config.ts'),
          projectRoot: node,
          appTree,
        }),
      );
      return runProcess([process.execPath, '--no-env-file', runner, 'explain'], node);
    };
    const withTree = await runOnNode(expanded.appTree);
    expect(withTree.stderr).toBe('');
    expect(withTree.exitCode).toBe(0);
    expect(Reflect.get(JSON.parse(withTree.stdout), 'processes')).toEqual(
      Reflect.get(fromDevkitRelease, 'processes'),
    );
    const withoutTree = await runOnNode(undefined);
    expect(withoutTree.exitCode).toBe(1);
    expect(withoutTree.stderr).toStartWith(
      'error: app-package-missing: package.json is not readable (ENOENT',
    );
  }, 120_000);

  test('the generated runner ends a refusal as one error line and exit 1, not as the code it stopped in', async () => {
    const root = await checkout({});
    const runner = path.join(root, 'runner.ts');
    await writeFile(path.join(root, 'empty.config.ts'), 'export const unrelated = 1;\n');
    await writeFile(
      runner,
      generatedRunnerSource({
        entrypoint: runner,
        declaration: path.join(root, 'empty.config.ts'),
        projectRoot: root,
      }),
    );
    const run = await runProcess(
      [process.execPath, '--no-env-file', runner, 'explain'],
      root,
    );
    expect(run.exitCode).toBe(1);
    const lines = run.stderr.trim().split('\n');
    expect(lines[0]).toStartWith('error: the release declaration exports none of');
    expect(lines.filter((line) => /^\s+at\s|^\s*\d+\s+\|/u.test(line))).toEqual([]);
    expect(lines.at(-1)).toStartWith('Next: ');
  }, 120_000);

  test('a script the release needs and the package lacks is refused by name', async () => {
    const { test: _absent, ...withoutTest } = SCRIPTS;
    await expect(explain(await checkout({ scripts: withoutTest }))).rejects.toThrow(
      'app-script-missing: ./package.json has no "test" script, and the release gates every candidate with it',
    );
    const { 'db:deploy': _deploy, ...withoutDeploy } = SCRIPTS;
    await expect(explain(await checkout({ scripts: withoutDeploy }))).rejects.toThrow(
      'app-script-missing: ./package.json has no "db:deploy" script, and prisma() generates its client and deploys its migrations with it',
    );
  }, 120_000);

  test('a typo is refused rather than read as a role, and one module declares one project', async () => {
    const typo = DECLARATION.replace('roles:', 'role:');
    await expect(explain(await checkout({ declaration: typo }))).rejects.toThrow(
      /unrecognized_keys[\s\S]*\brole\b/,
    );
    expect(() =>
      Reflect.apply(defineApp, undefined, [
        {
          id: 'anon-bot',
          runtime: { launcher: '/usr/local/bin/bun', user: 'app', group: 'app' },
          budget: { memoryMb: 512, cpuPercent: 50 },
          role: { bot: telegramBot({ apiRoot: 'https://api.telegram.org' }) },
          errors: ['unhandled'],
        },
      ]),
    ).toThrow(/role/);
    const twice = `${DECLARATION}export const managedApplicationRelease = { project: {} };\n`;
    await expect(explain(await checkout({ declaration: twice }))).rejects.toThrow(
      'app-declaration-twice',
    );
    /* The Bot API is named, never assumed. */
    expect(() => telegramBot({})).toThrow('telegramBot names the Bot API it polls once');
  }, 120_000);

  test('a preset that still names a port is told by name what to do, not given a schema error', () => {
    for (const listening of [bunApi, nextApp])
      expect(() => Reflect.apply(listening, undefined, [{ port: 3000 }])).toThrow(
        /^role-port-issued-by-node: (bunApi|nextApp) names port 3000, and a role's port is issued by the node it runs on, in PORT\. Delete port from (bunApi|nextApp)\(\{ \.\.\. \}\); the port the role is served on today is kept/,
      );
    const silent =
      /^role-port-issued-by-node: (bunWorker|telegramBot) names port 3001, and a (bunWorker|telegramBot) role listens on no port\. Delete port from/;
    expect(() => Reflect.apply(bunWorker, undefined, [{ port: 3001 }])).toThrow(silent);
    expect(() =>
      Reflect.apply(telegramBot, undefined, [
        { apiRoot: 'https://api.telegram.org', port: 3001 },
      ]),
    ).toThrow(silent);
    /* A role written without its preset function is told the same. */
    expect(() =>
      Reflect.apply(defineApp, undefined, [
        {
          id: 'shop',
          runtime: { launcher: '/usr/local/bin/bun', user: 'app', group: 'app' },
          budget: { memoryMb: 512, cpuPercent: 50 },
          roles: { api: { preset: 'bunApi', port: 3002 } },
          errors: ['unhandled'],
        },
      ]),
    ).toThrow('role-port-issued-by-node: bunApi names port 3002');
    /* Negative control: the same presets without a port are roles. */
    expect(bunApi({}).preset).toBe('bunApi');
    expect(bunWorker().preset).toBe('bunWorker');
  });

  test('devkit-doctor reads the short declaration the way devkit-release does, and names one that does not expand', async () => {
    const read = await operationalChecks(await checkout({}), undefined);
    const byId = new Map(read.map((check) => [check.id, check]));
    /* Expanded, the declaration is a release project: the manifest is there, not "does not load". */
    expect(byId.get('runtime-manifest')).toMatchObject({ status: 'passed' });
    expect(read.some((check) => check.detail.includes('does not load'))).toBe(false);
    const { test: _absent, ...withoutTest } = SCRIPTS;
    const refused = await operationalChecks(
      await checkout({ scripts: withoutTest }),
      undefined,
    );
    expect(refused).toEqual([
      {
        id: 'release-engine',
        status: 'failed',
        blocking: true,
        detail:
          'devkit.config.ts does not expand to a release: app-script-missing: ./package.json has no "test" script, and the release gates every candidate with it. Add it to scripts, or declare the role on the lower level (defineManagedApplicationRelease)',
      },
    ]);
  }, 120_000);

  test('a declaration that still imports the release profile reader is refused by devkit-release before it loads', async () => {
    const declaration = `import { loadReleaseProfile } from 'stitchdevkit/release';\n${DECLARATION}`;
    await expect(explain(await checkout({ declaration }))).rejects.toThrow(
      'release-profile-removed: the declaration imports loadReleaseProfile',
    );
  }, 120_000);

  test('a role in a package of its own is built by that package and selected by its workspace dependencies', async () => {
    const root = await checkout({});
    await mkdir(path.join(root, 'apps/api/src'), { recursive: true });
    await mkdir(path.join(root, 'packages/db'), { recursive: true });
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'shop',
        private: true,
        workspaces: ['apps/*', 'packages/*'],
        scripts: SCRIPTS,
      }),
    );
    await writeFile(
      path.join(root, 'apps/api/package.json'),
      JSON.stringify({
        name: '@shop/api',
        scripts: { build: 'bun build src/index.ts --outdir dist' },
        dependencies: { '@shop/db': 'workspace:*', zod: '^4' },
      }),
    );
    await writeFile(
      path.join(root, 'packages/db/package.json'),
      JSON.stringify({ name: '@shop/db' }),
    );
    const release = await expandApp(
      defineApp({
        id: 'shop',
        runtime: { launcher: '/usr/local/bin/bun', user: 'app', group: 'app' },
        budget: { memoryMb: 512, cpuPercent: 50 },
        roles: { api: bunApi({ dir: 'apps/api' }) },
        errors: ['unhandled'],
      }),
      root,
    );
    const role = release.declaration.roles[0];
    expect(role?.inputs).toEqual([
      'apps/api/**',
      'packages/db/**',
      'package.json',
      'bun.lock',
    ]);
    expect(role?.scripts).toEqual({ build: 'build' });
    expect(release.project.processes[0]?.portEnv).toEqual(['PORT']);
    /* A role's package without a build script is refused by name. */
    await writeFile(
      path.join(root, 'apps/api/package.json'),
      JSON.stringify({ name: '@shop/api' }),
    );
    await expect(
      expandApp(
        defineApp({
          id: 'shop',
          runtime: { launcher: '/usr/local/bin/bun', user: 'app', group: 'app' },
          budget: { memoryMb: 512, cpuPercent: 50 },
          roles: { api: bunApi({ dir: 'apps/api' }) },
          errors: ['unhandled'],
        }),
        root,
      ),
    ).rejects.toThrow('app-script-missing: apps/api/package.json has no "build" script');
  }, 120_000);

  test('two roles of one package are one component, built whole, and each names the file it runs', async () => {
    const root = await checkout({});
    const app = (roles: Parameters<typeof defineApp>[0]['roles']) =>
      defineApp({
        id: 'shop',
        runtime: { launcher: '/usr/local/bin/bun', user: 'app', group: 'app' },
        budget: { memoryMb: 512, cpuPercent: 50 },
        roles,
        errors: ['unhandled'],
      });
    const release = await expandApp(
      app({
        api: bunApi({ entry: 'dist/api.js' }),
        jobs: bunWorker({ entry: 'dist/jobs.js' }),
      }),
      root,
    );
    /* No role keeps a boundary of its own: the package's one build serves both. */
    expect(
      release.declaration.roles.map((role) => [
        role.id,
        role.entrypoint,
        role.inputs,
        role.outputs,
        role.scripts,
      ]),
    ).toEqual([
      ['api', 'dist/api.js', undefined, undefined, undefined],
      ['jobs', 'dist/jobs.js', undefined, undefined, undefined],
    ]);
    expect([release.declaration.inputs, release.declaration.outputs]).toEqual([
      ['src/**', 'package.json', 'bun.lock'],
      ['dist'],
    ]);
    expect(release.project.processes.map((process) => process.executable)).toEqual([
      'dist/api.js',
      'dist/jobs.js',
    ]);
    /* The same two roles on their default entry would run one file twice. */
    await expect(
      expandApp(app({ api: bunApi(), jobs: bunWorker() }), root),
    ).rejects.toThrow('app-roles-share-entry: roles api and jobs both run dist/index.js');
  }, 120_000);
});
