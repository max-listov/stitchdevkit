import { describe, expect, test } from 'bun:test';
import { chmod, mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { buildScopeReentryArgv } from '../src/node/run-scope-reentry.ts';
import { rerunArgv } from '../src/runner/release-runner-program.ts';

const tempRoot = temporaryRoots({ lifetime: 'file' });
const SDK_ROOT = path.resolve(import.meta.dir, '../..');
const MULTICALL_CLI = path.resolve(
  import.meta.dir,
  '../src/node/commands/multicall-cli.ts',
);
const MULTICALL_COMPILE = path.resolve(
  import.meta.dir,
  '../src/node/commands/multicall-compile.ts',
);
const RUN_PLACE_CLI = path.resolve(import.meta.dir, '../src/node/run-place-cli.ts');

const PRINT_ENV_SHELL = [
  'printf "%s|%s|%s|%s"',
  ...['NODE_ENV', 'DATABASE_URL', 'DOTENV_SECRET', 'EXPLICIT_VAR'].map(
    (name) => `"\${${name}:-unset}"`,
  ),
].join(' ');
const PRINT_ENV_BUN =
  'process.stdout.write([Bun.env.NODE_ENV ?? "unset", Bun.env.DATABASE_URL ?? "unset", Bun.env.EXPLICIT_VAR ?? "unset"].join("|"))';

function cleanCallerEnv(homeDir: string, extraPath?: string): Record<string, string> {
  const bunDir = path.dirname(process.execPath);
  const basePath = Bun.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
  const combinedPath = [extraPath, bunDir, basePath].filter(Boolean).join(':');
  return {
    PATH: combinedPath,
    HOME: homeDir,
    TMPDIR: homeDir,
    EXPLICIT_VAR: '1',
  };
}

async function createDotenvProject(
  options: { bunfig?: string; bunfigPreload?: string } = {},
) {
  const root = await tempRoot('devkit-run-dotenv-');
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const binDir = path.join(project, 'node_modules/.bin');
  await mkdir(home, { recursive: true });
  await mkdir(binDir, { recursive: true });
  await writeFile(
    path.join(project, '.env'),
    'NODE_ENV=development\nDATABASE_URL=postgres://fixture-only\nDOTENV_SECRET=from-dotenv\n',
  );
  await writeFile(
    path.join(project, 'package.json'),
    `${JSON.stringify(
      {
        name: 'dotenv-isolation-fixture',
        private: true,
        scripts: {
          probe: `devkit-run --observe-only --label probe --kind verify -- sh -c '${PRINT_ENV_SHELL}'`,
        },
      },
      null,
      2,
    )}\n`,
  );
  if (options.bunfigPreload !== undefined) {
    await writeFile(path.join(project, 'bunfig-preload.ts'), options.bunfigPreload);
  }
  if (options.bunfig !== undefined) {
    await writeFile(path.join(project, 'bunfig.toml'), options.bunfig);
  }
  const localRunBin = path.join(binDir, 'devkit-run');
  await symlink(RUN_PLACE_CLI, localRunBin);
  return { root, home, project, binDir, localRunBin };
}

describe('devkit run and devkit-run do not autoload <cwd>/.env', () => {
  test('negative control: bare bun in the fixture directory autoloads .env and bunfig.toml preload', async () => {
    const markerName = 'bunfig-preload-ran.txt';
    const { home, project } = await createDotenvProject({
      bunfig: 'preload = ["./bunfig-preload.ts"]\n',
      bunfigPreload: `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(markerName)}, 'preloaded');\n`,
    });
    const result = await runProcess([process.execPath, '-e', PRINT_ENV_BUN], project, {
      environment: cleanCallerEnv(home),
      timeoutMs: 30_000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('development|postgres://fixture-only|1');
    expect(await readFile(path.join(project, markerName), 'utf8')).toBe('preloaded');
  });

  test('compiled stitchdevkit-node (`devkit run`) ignores <cwd>/.env and bunfig.toml while preserving explicit env', async () => {
    const markerName = 'bunfig-preload-ran.txt';
    const { root, home, project } = await createDotenvProject({
      bunfig: 'preload = ["./bunfig-preload.ts"]\n',
      bunfigPreload: `import { writeFileSync } from 'node:fs';\nwriteFileSync(${JSON.stringify(markerName)}, 'preloaded');\n`,
    });
    const compiledDir = path.join(root, 'compiled');
    await mkdir(compiledDir, { recursive: true });
    const compiledBinary = path.join(compiledDir, 'stitchdevkit-node');
    const devkitLink = path.join(compiledDir, 'devkit');

    const built = await runProcess(
      [process.execPath, MULTICALL_COMPILE, MULTICALL_CLI, compiledBinary],
      SDK_ROOT,
      { timeoutMs: 120_000 },
    );
    expect([built.exitCode, built.stderr]).toEqual([0, '']);
    await chmod(compiledBinary, 0o755);
    await symlink(compiledBinary, devkitLink);

    const shellRun = await runProcess(
      [
        devkitLink,
        'run',
        '--observe-only',
        '--label',
        'probe',
        '--kind',
        'verify',
        '--',
        'sh',
        '-c',
        PRINT_ENV_SHELL,
      ],
      project,
      {
        environment: cleanCallerEnv(home),
        timeoutMs: 30_000,
      },
    );
    expect([shellRun.exitCode, shellRun.stdout]).toEqual([0, 'unset|unset|unset|1']);
    expect(await Bun.file(path.join(project, markerName)).exists()).toBe(false);

    const childBun = await runProcess(
      [
        devkitLink,
        'run',
        '--observe-only',
        '--label',
        'probe-child-bun',
        '--kind',
        'verify',
        '--',
        process.execPath,
        '-e',
        PRINT_ENV_BUN,
      ],
      project,
      {
        environment: cleanCallerEnv(home),
        timeoutMs: 30_000,
      },
    );
    expect([childBun.exitCode, childBun.stdout]).toEqual([
      0,
      'development|postgres://fixture-only|1',
    ]);

    const childBunNoEnv = await runProcess(
      [
        devkitLink,
        'run',
        '--observe-only',
        '--label',
        'probe-child-clean',
        '--kind',
        'verify',
        '--',
        process.execPath,
        '--no-env-file',
        '-e',
        PRINT_ENV_BUN,
      ],
      project,
      {
        environment: cleanCallerEnv(home),
        timeoutMs: 30_000,
      },
    );
    expect([childBunNoEnv.exitCode, childBunNoEnv.stdout]).toEqual([0, 'unset|unset|1']);
  }, 180_000);

  test('local devkit-run does not autoload <cwd>/.env directly, via bun x, or via bun run with bunfig env=false', async () => {
    const { home, project, binDir, localRunBin } = await createDotenvProject();

    const direct = await runProcess(
      [
        localRunBin,
        '--observe-only',
        '--label',
        'probe-direct',
        '--kind',
        'verify',
        '--',
        'sh',
        '-c',
        PRINT_ENV_SHELL,
      ],
      project,
      {
        environment: cleanCallerEnv(home, binDir),
        timeoutMs: 30_000,
      },
    );
    expect([direct.exitCode, direct.stdout]).toEqual([0, 'unset|unset|unset|1']);

    const childBun = await runProcess(
      [
        localRunBin,
        '--observe-only',
        '--label',
        'probe-child-bun',
        '--kind',
        'verify',
        '--',
        process.execPath,
        '-e',
        PRINT_ENV_BUN,
      ],
      project,
      {
        environment: cleanCallerEnv(home, binDir),
        timeoutMs: 30_000,
      },
    );
    expect([childBun.exitCode, childBun.stdout]).toEqual([
      0,
      'development|postgres://fixture-only|1',
    ]);

    const childBunNoEnv = await runProcess(
      [
        localRunBin,
        '--observe-only',
        '--label',
        'probe-child-clean',
        '--kind',
        'verify',
        '--',
        process.execPath,
        '--no-env-file',
        '-e',
        PRINT_ENV_BUN,
      ],
      project,
      {
        environment: cleanCallerEnv(home, binDir),
        timeoutMs: 30_000,
      },
    );
    expect([childBunNoEnv.exitCode, childBunNoEnv.stdout]).toEqual([0, 'unset|unset|1']);

    const viaBunx = await runProcess(
      [
        process.execPath,
        '--no-env-file',
        'x',
        'devkit-run',
        '--observe-only',
        '--label',
        'probe-bunx',
        '--kind',
        'verify',
        '--',
        'sh',
        '-c',
        PRINT_ENV_SHELL,
      ],
      project,
      {
        environment: cleanCallerEnv(home, binDir),
        timeoutMs: 30_000,
      },
    );
    expect([viaBunx.exitCode, viaBunx.stdout]).toEqual([0, 'unset|unset|unset|1']);

    await writeFile(path.join(project, 'bunfig.toml'), 'env = true\n');
    const directWithBunfigTrue = await runProcess(
      [
        localRunBin,
        '--observe-only',
        '--label',
        'probe-bunfig-true',
        '--kind',
        'verify',
        '--',
        'sh',
        '-c',
        PRINT_ENV_SHELL,
      ],
      project,
      {
        environment: cleanCallerEnv(home, binDir),
        timeoutMs: 30_000,
      },
    );
    expect([directWithBunfigTrue.exitCode, directWithBunfigTrue.stdout]).toEqual([
      0,
      'unset|unset|unset|1',
    ]);

    await writeFile(path.join(project, 'bunfig.toml'), 'env = false\n');
    const viaBunRun = await runProcess([process.execPath, 'run', 'probe'], project, {
      environment: cleanCallerEnv(home, binDir),
      timeoutMs: 30_000,
    });
    expect([viaBunRun.exitCode, viaBunRun.stdout.trim()]).toEqual([
      0,
      'unset|unset|unset|1',
    ]);
  }, 60_000);

  test('internal re-entry helpers and declared SDK bins opt out of dotenv autoload', async () => {
    const reentry = buildScopeReentryArgv(['systemd-run', '--scope'], ['--help']);
    expect(reentry.slice(0, 4)).toEqual([
      'systemd-run',
      '--scope',
      process.execPath,
      '--no-env-file',
    ]);
    expect(rerunArgv('/usr/bin/bun', ['/app/runner.ts'], ['check'])).toEqual([
      '/usr/bin/bun',
      '--no-env-file',
      '/app/runner.ts',
      'check',
    ]);
    expect(
      rerunArgv('/usr/local/bin/runner', ['/$bunfs/root/runner'], ['check']),
    ).toEqual(['/usr/local/bin/runner', 'check']);

    const manifest = JSON.parse(
      await readFile(path.join(SDK_ROOT, 'package.json'), 'utf8'),
    );
    const binPaths = new Set<string>([
      ...Object.values<string>(manifest.bin ?? {}),
      ...Object.values<string>(manifest.entrypoints ?? {}),
    ]);
    expect(binPaths.size).toBeGreaterThan(0);
    for (const relativePath of binPaths) {
      const source = await readFile(path.join(SDK_ROOT, relativePath), 'utf8');
      expect(source.startsWith('#!/usr/bin/env -S bun --no-env-file\n')).toBe(true);
    }
  });
});
