import { expect, test } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, realpath, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { runManagedFrozenInstall } from '../src/build/managed-install.ts';

const tempRoot = temporaryRoots();
async function command(root: string, args: string[]) {
  const {
    exitCode: code,
    stdout: out,
    stderr: error,
  } = await runProcess([process.execPath, ...args], root, {
    environmentWith: { BUN_INSTALL_CACHE_DIR: path.join(root, '.fixture-cache') },
    timeoutMs: 115_000,
  });
  if (code !== 0) throw new Error(`fixture failed: ${out}\n${error}`);
}
async function fixture(patched = false) {
  const root = await tempRoot('managed-install-');
  await mkdir(path.join(root, 'packages/app'), { recursive: true });
  const manifest = {
    private: true,
    workspaces: ['packages/*'],
    dependencies: { 'is-number': '7.0.0', 'fixture-app': 'workspace:*' },
    devDependencies: { 'is-odd': '3.0.1' },
    optionalDependencies: { '@biomejs/cli-linux-x64': '2.5.14' },
  };
  await writeFile(path.join(root, 'package.json'), JSON.stringify(manifest));
  await writeFile(
    path.join(root, 'packages/app/package.json'),
    JSON.stringify({
      name: 'fixture-app',
      version: '1.0.0',
      dependencies: { 'is-number': '7.0.0' },
    }),
  );
  await command(root, ['install', '--linker', 'isolated']);
  if (patched) {
    await command(root, ['patch', 'is-number@7.0.0']);
    const file = path.join(root, 'node_modules/is-number/index.js');
    await writeFile(file, `${await readFile(file, 'utf8')}\n// managed fixture patch\n`);
    await command(root, ['patch', '--commit', 'is-number@7.0.0']);
  }
  const stale = path.join(
    root,
    'node_modules/.bun/stale-fixture@9.9.9/node_modules/stale-fixture',
  );
  await mkdir(stale, { recursive: true });
  await writeFile(
    path.join(stale, 'package.json'),
    JSON.stringify({ name: 'stale-fixture', version: '9.9.9' }),
  );
  return { root, stale, manifest };
}
const options = { timeoutMs: 60000, maxOutputBytes: 1_048_576, onOutput: async () => {} };

test('real frozen Bun install and prune retain workspace/dev/optional native/patch packages', async () => {
  const f = await fixture(true);
  const lock = await readFile(path.join(f.root, 'bun.lock'));
  const workspace = await realpath(path.join(f.root, 'node_modules/fixture-app'));
  await runManagedFrozenInstall({
    ...options,
    scratchRoot: f.root,
    install: { boundaries: [f.root] },
  });
  expect(existsSync(f.stale)).toBe(false);
  expect(await readFile(path.join(f.root, 'bun.lock'))).toEqual(lock);
  expect(await realpath(path.join(f.root, 'node_modules/fixture-app'))).toBe(workspace);
  expect(
    await readFile(path.join(f.root, 'node_modules/is-number/index.js'), 'utf8'),
  ).toContain('managed fixture patch');
  expect(existsSync(path.join(f.root, 'node_modules/is-odd/index.js'))).toBe(true);
  if (process.platform === 'linux' && process.arch === 'x64') {
    const binary = path.join(f.root, 'node_modules/@biomejs/cli-linux-x64/biome');
    expect(existsSync(binary)).toBe(true);
    const probe = await runProcess([binary, '--version'], process.cwd());
    expect(probe.stdout).toContain('2.5.14');
    expect(probe.exitCode).toBe(0);
  }
}, 120000);

test('failed frozen install never prunes stale entries or rewrites the lock', async () => {
  const f = await fixture();
  const lock = await readFile(path.join(f.root, 'bun.lock'));
  await writeFile(
    path.join(f.root, 'package.json'),
    JSON.stringify({ ...f.manifest, dependencies: { 'is-number': '6.0.0' } }),
  );
  await expect(
    runManagedFrozenInstall({
      ...options,
      scratchRoot: f.root,
      install: { boundaries: [f.root] },
    }),
  ).rejects.toThrow('managed-install-command-failed');
  expect(existsSync(f.stale)).toBe(true);
  expect(await readFile(path.join(f.root, 'bun.lock'))).toEqual(lock);
});

/*
 * Bun extracts each package into `.<hash>-<n>.<package>` under `BUN_TMPDIR` and an install stopped
 * mid-extraction leaves that directory there, so the install's temporary directory is the run's own and
 * not the machine's `/tmp`. A lifecycle script of the project sees the environment the install runs in.
 */
test('the install is given a temporary directory inside the scratch it is disposed with', async () => {
  const f = await fixture();
  await writeFile(
    path.join(f.root, 'package.json'),
    JSON.stringify({
      ...f.manifest,
      scripts: {
        postinstall: `bun -e "await Bun.write('install-tmpdir', Bun.env.BUN_TMPDIR ?? '')"`,
      },
    }),
  );
  await runManagedFrozenInstall({
    ...options,
    scratchRoot: f.root,
    install: { boundaries: [f.root] },
  });
  const physical = await realpath(f.root);
  expect(await readFile(path.join(f.root, 'install-tmpdir'), 'utf8')).toBe(
    path.join(physical, 'node_modules/.cache/bun-temporary'),
  );
});

test('all boundaries must be inside scratch before any install can run', async () => {
  const f = await fixture();
  const other = await fixture();
  await expect(
    runManagedFrozenInstall({
      ...options,
      scratchRoot: f.root,
      install: { boundaries: [f.root, other.root] },
    }),
  ).rejects.toThrow('managed-install-boundary-outside-scratch');
  expect(existsSync(f.stale)).toBe(true);
  expect(existsSync(other.stale)).toBe(true);
  await expect(
    runManagedFrozenInstall({
      ...options,
      scratchRoot: f.root,
      install: { boundaries: [path.join(f.root, 'packages/app')] },
    }),
  ).rejects.toThrow('ENOENT');
});

/*
 * macOS names its temporary directory through a link above it (`/var` → `/private/var`). The
 * scratch moves with that link and is still the scratch; a link inside it that leaves it is not.
 */
test('a scratch named through a linked parent is accepted, a link leaving the scratch is not', async () => {
  const f = await fixture();
  const alias = path.join(await tempRoot('managed-install-alias-'), 'linked');
  await symlink(path.dirname(f.root), alias);
  const named = path.join(alias, path.basename(f.root));
  await runManagedFrozenInstall({
    ...options,
    scratchRoot: named,
    install: { boundaries: [named] },
  });
  expect(existsSync(f.stale)).toBe(false);

  const outside = await fixture();
  await symlink(outside.root, path.join(f.root, 'escape'));
  await expect(
    runManagedFrozenInstall({
      ...options,
      scratchRoot: named,
      install: { boundaries: [path.join(named, 'escape')] },
    }),
  ).rejects.toThrow('managed-install-boundary-outside-scratch');
  expect(existsSync(outside.stale)).toBe(true);
});

test('ambient managed frozen install strips inherited Bun inspector variables while preserving explicit env overrides', async () => {
  const f = await fixture();
  const captured = path.join(f.root, 'install-inspector-env.json');
  const postinstallScript = path.join(f.root, 'capture-env.ts');
  const preloadLog = path.join(f.root, 'preload.log');
  const preloadFile = path.join(f.root, 'preload.ts');
  const explicitPreload = path.join(f.root, 'explicit-preload.ts');
  const driver = path.join(f.root, 'driver.ts');
  const managedInstallModule = path.resolve(
    import.meta.dir,
    '../src/build/managed-install.ts',
  );

  await writeFile(
    preloadFile,
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(preloadLog)}, \`\${process.pid}\\n\`);\n`,
  );
  await writeFile(explicitPreload, '// valid explicit preload\n');
  await writeFile(
    postinstallScript,
    [
      `await Bun.write(${JSON.stringify(captured)}, JSON.stringify({`,
      '  inspect: Bun.env.BUN_INSPECT ?? null,',
      '  connectTo: Bun.env.BUN_INSPECT_CONNECT_TO ?? null,',
      '  notify: Bun.env.BUN_INSPECT_NOTIFY ?? null,',
      '  preload: Bun.env.BUN_INSPECT_PRELOAD ?? null,',
      '  kept: Bun.env.KEEP_ME ?? null,',
      '  explicit: Bun.env.EXPLICIT_ENV ?? null,',
      '}));',
    ].join('\n'),
  );
  await writeFile(
    path.join(f.root, 'package.json'),
    JSON.stringify({
      ...f.manifest,
      scripts: {
        postinstall: `bun ${postinstallScript}`,
      },
    }),
  );
  await writeFile(
    driver,
    [
      `import { runManagedFrozenInstall } from ${JSON.stringify(managedInstallModule)};`,
      'await runManagedFrozenInstall({',
      `  scratchRoot: ${JSON.stringify(f.root)},`,
      `  install: { boundaries: [${JSON.stringify(f.root)}] },`,
      `  env: { BUN_INSPECT_PRELOAD: ${JSON.stringify(explicitPreload)}, EXPLICIT_ENV: 'yes' },`,
      '  timeoutMs: 60_000,',
      '  maxOutputBytes: 1_048_576,',
      '  onOutput: async () => {},',
      '});',
    ].join('\n'),
  );

  const ran = await runProcess([process.execPath, driver], f.root, {
    environmentWith: {
      KEEP_ME: 'kept',
      BUN_INSPECT: 'ws://127.0.0.1:0/devkit-test',
      BUN_INSPECT_CONNECT_TO: `unix://${path.join(f.root, 'stale.sock')}`,
      BUN_INSPECT_NOTIFY: `unix://${path.join(f.root, 'notify.sock')}`,
      BUN_INSPECT_PRELOAD: preloadFile,
    },
    timeoutMs: 90_000,
  });
  expect(ran.exitCode, ran.stderr).toBe(0);
  expect(JSON.parse(await readFile(captured, 'utf8'))).toEqual({
    inspect: null,
    connectTo: null,
    notify: null,
    preload: explicitPreload,
    kept: 'kept',
    explicit: 'yes',
  });
  /* Inherited preload ran once in the outer driver process and never in bun install/postinstall children. */
  expect((await readFile(preloadLog, 'utf8')).trim().split('\n')).toHaveLength(1);
}, 120_000);
