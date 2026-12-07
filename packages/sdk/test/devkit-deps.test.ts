import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import {
  evaluateOutdatedRows,
  parseBunOutdatedStdout,
} from '../src/deps/outdated-check.ts';
import {
  DEFAULT_NPM_REGISTRY,
  type RegistryMetadataFetcher,
  type RegistryPackageMetadata,
  resolveLatestStableVersion,
} from '../src/deps/stable-registry.ts';
import { type DepsCommandRunner, upgradeDependencies } from '../src/deps/upgrade.ts';

const tempRoot = temporaryRoots();
const DEPS_CLI = path.resolve(import.meta.dir, '../src/deps-cli.ts');
const jsonText = (v: unknown, indent = 2) => `${JSON.stringify(v, null, indent)}\n`;
const readJson = async (r: string, rel: string) =>
  JSON.parse(await readFile(path.join(r, rel), 'utf8'));
const pkg = (name: string, fields: Record<string, unknown>, indent = 2) =>
  jsonText({ name, private: true, ...fields }, indent);
const pinPassport = (
  repositoryId: string,
  pin: Record<string, { range: string; reason: string }>,
) =>
  jsonText({
    schemaVersion: 1,
    identity: { repositoryId },
    rules: { dependencies: { pin } },
  });
const vers = (...list: string[]) => Object.fromEntries(list.map((v) => [v, {}]));
const pkgMeta = (
  latest: string,
  extra: Record<string, { readonly deprecated?: string }> = {},
): RegistryPackageMetadata => ({
  'dist-tags': { latest },
  versions: { [latest]: {}, ...extra },
});

async function writeTree(files: Record<string, string>): Promise<string> {
  const root = await tempRoot('devkit-deps-');
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return root;
}

function makeRegistryFetcher(
  catalog: Readonly<Record<string, RegistryPackageMetadata>>,
  fetchedNames?: string[],
): RegistryMetadataFetcher {
  return async (packageName) => {
    fetchedNames?.push(packageName);
    const entry = catalog[packageName];
    if (entry === undefined) throw new Error(`Unexpected lookup: ${packageName}`);
    return entry;
  };
}

function makeStubRunner(outdatedStdout: string, cmds: string[][]): DepsCommandRunner {
  const encoder = new TextEncoder();
  return async ({ argv }) => {
    cmds.push(argv.slice(1));
    return {
      exitCode: 0,
      signal: null,
      descendantsStopped: false,
      stdout: encoder.encode(argv.includes('outdated') ? outdatedStdout : ''),
      stderr: new Uint8Array(),
    };
  };
}

const writeTgzField = (tar: Uint8Array, offset: number, text: string) => {
  for (let i = 0; i < text.length; i += 1) tar[offset + i] = text.charCodeAt(i);
};

/** Build a valid minimal POSIX ustar `.tgz` archive containing `package/package.json`. */
function createMinimalPackageTgz(packageName: string, version: string): Uint8Array {
  const body = new TextEncoder().encode(jsonText({ name: packageName, version }));
  const tar = new Uint8Array(2048);
  const sz = `${body.byteLength.toString(8).padStart(11, '0')}\0`;
  writeTgzField(tar, 0, 'package/package.json');
  writeTgzField(tar, 100, '0000644\x000000000\x000000000\x00');
  writeTgzField(tar, 124, `${sz}00000000000\x00        0`);
  writeTgzField(tar, 257, 'ustar\x0000');
  const sum = tar.subarray(0, 512).reduce((acc, b) => acc + b, 0);
  writeTgzField(tar, 148, `${sum.toString(8).padStart(6, '0')}\0 `);
  tar.set(body, 512);
  return Bun.gzipSync(tar);
}

function startMockNpmRegistry(
  packages: Readonly<Record<string, RegistryPackageMetadata>>,
) {
  const tarballs = new Map<string, { bytes: Uint8Array; integrity: string }>();
  for (const [name, spec] of Object.entries(packages)) {
    for (const version of Object.keys(spec.versions ?? {})) {
      const bytes = createMinimalPackageTgz(name, version);
      const integrity = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
      tarballs.set(`${encodeURIComponent(name)}-${version}.tgz`, { bytes, integrity });
    }
  }
  let serverPort = 0;
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request): Response {
      const pathname = new URL(request.url).pathname;
      if (pathname.startsWith('/tarballs/')) {
        const entry = tarballs.get(pathname.slice(10));
        return entry
          ? new Response(Buffer.from(entry.bytes))
          : new Response('404', { status: 404 });
      }
      const pkgName = decodeURIComponent(pathname.slice(1));
      const spec = packages[pkgName];
      if (!spec) return new Response('404', { status: 404 });
      const versions = Object.fromEntries(
        Object.entries(spec.versions ?? {}).map(([version, meta]) => {
          const key = `${encodeURIComponent(pkgName)}-${version}.tgz`;
          const tarball = `http://127.0.0.1:${serverPort}/tarballs/${key}`;
          const dist = { tarball, integrity: tarballs.get(key)?.integrity };
          const dep =
            meta?.deprecated !== undefined ? { deprecated: meta.deprecated } : {};
          return [version, { name: pkgName, version, ...dep, dist }];
        }),
      );
      return Response.json({ name: pkgName, 'dist-tags': spec['dist-tags'], versions });
    },
  });
  serverPort = server.port ?? 0;
  return { url: `http://127.0.0.1:${serverPort}`, stop: () => server.stop(true) };
}

describe('resolveLatestStableVersion', () => {
  test('prefers clean dist-tags.latest and skips alpha/beta/rc/canary and deprecated 1000.0.0', () => {
    const pre = vers('3.0.0-alpha.1', '3.0.0-beta.2', '3.0.0-rc.1', '3.0.0-canary.9');
    expect(resolveLatestStableVersion('clean-pkg', pkgMeta('2.4.0', pre))).toBe('2.4.0');
    const rc = vers('7.8.0', '7.9.2', '8.0.0-alpha.1', '9.0.0-canary.0');
    expect(resolveLatestStableVersion('rc-latest-pkg', pkgMeta('8.0.0-rc.1', rc))).toBe(
      '7.9.2',
    );
    const dep = pkgMeta('1000.0.0', {
      '0.81.4': { deprecated: '' },
      '0.88.1': {},
      '0.89.0-rc.0': {},
      '1000.0.0': { deprecated: 'Accidental publication' },
    });
    expect(resolveLatestStableVersion('react-native', dep)).toBe('0.88.1');
  });
});

describe('upgradeDependencies deterministic registry behavior', () => {
  test('upgrades workspace monorepo preserving prefixes, stitchdevkit exact pin, peerDependencies, passport pins and skipped specs', async () => {
    const root = await writeTree({
      'package.json': pkg('example-mono', {
        workspaces: ['packages/*'],
        dependencies: {
          'caret-lib': '^1.0.0',
          'tilde-lib': '~2.0.0',
          'exact-lib': '3.0.0',
          stitchdevkit: '^0.300.0',
          'pinned-global': '^1.5.0',
          'deprecated-latest': '^0.80.0',
          'local-file': 'file:./vendor/local.tgz',
          'linked-pkg': 'link:../linked',
          'git-pkg': 'git+https://example.com/repo.git',
        },
        peerDependencies: { 'peer-only': '^1.0.0' },
      }),
      'packages/frontend/package.json': pkg(
        '@example/frontend',
        {
          dependencies: {
            '@example/shared': 'workspace:*',
            tailwindcss: '^3.4.19',
            'caret-lib': '^1.1.0',
          },
          devDependencies: { 'rc-only-latest': '^7.0.0' },
          optionalDependencies: { 'opt-lib': '~1.0.0' },
          peerDependencies: { 'caret-lib': '^1.0.0' },
        },
        4,
      ),
      'packages/backend/package.json': pkg('@example/backend', {
        dependencies: {
          tailwindcss: '^3.4.0',
          stitchdevkit: 'file:../../vendor/stitchdevkit.tgz',
        },
      }),
      '.passport.json': pinPassport('example/mono', {
        'pinned-global': { range: '^1.0.0', reason: 'Global pin held on v1' },
        'packages/frontend:tailwindcss': {
          range: '^3.4.19',
          reason: 'NativeWind v4 requires Tailwind v3',
        },
      }),
    });

    const fetched: string[] = [];
    const cmds: string[][] = [];
    const registry = makeRegistryFetcher(
      {
        'caret-lib': pkgMeta('1.5.0'),
        'tilde-lib': pkgMeta('2.3.4'),
        'exact-lib': pkgMeta('3.2.1'),
        stitchdevkit: pkgMeta('0.306.3'),
        tailwindcss: pkgMeta('4.1.0', { '3.4.19': {} }),
        'deprecated-latest': {
          'dist-tags': { latest: '1000.0.0' },
          versions: { '0.88.1': {}, '1000.0.0': { deprecated: 'Accidental' } },
        },
        'rc-only-latest': pkgMeta('8.0.0-rc.1', { '7.9.2': {}, '8.0.0-canary.3': {} }),
        'opt-lib': pkgMeta('1.4.0'),
      },
      fetched,
    );
    const outdatedTable = [
      'bun outdated v1.4.5',
      '│ Package              │ Current │ Update │ Latest     │ Workspace         │',
      '│ pinned-global        │ 1.0.0   │ 1.0.0  │ 2.0.0      │ example-mono      │',
      '│ tailwindcss          │ 3.4.19  │ 3.4.19 │ 4.1.0      │ @example/frontend │',
      '│ deprecated-latest    │ 0.88.1  │ 0.88.1 │ 1000.0.0   │ example-mono      │',
      '│ rc-only-latest (dev) │ 7.9.2   │ 7.9.2  │ 8.0.0-rc.1 │ @example/frontend │',
      '│ peer-only (peer)     │ 1.0.0   │ 1.0.0  │ 2.0.0      │ example-mono      │',
    ].join('\n');

    const result = await upgradeDependencies({
      cwd: root,
      fetchRegistryMetadata: registry,
      runCommand: makeStubRunner(outdatedTable, cmds),
    });
    expect(result).toMatchObject({
      status: 'ok',
      hasWorkspaces: true,
      remainingUnpinnedStable: [],
    });
    expect(result.outdatedExempted).toHaveLength(5);
    expect(fetched).not.toContain('pinned-global');
    expect(cmds).toEqual([['install'], ['outdated', '-r']]);
    expect(await readJson(root, 'package.json')).toMatchObject({
      dependencies: {
        'caret-lib': '^1.5.0',
        'tilde-lib': '~2.3.4',
        'exact-lib': '3.2.1',
        stitchdevkit: '0.306.3',
        'pinned-global': '^1.0.0',
        'deprecated-latest': '^0.88.1',
        'local-file': 'file:./vendor/local.tgz',
        'linked-pkg': 'link:../linked',
        'git-pkg': 'git+https://example.com/repo.git',
      },
      peerDependencies: { 'peer-only': '^1.0.0' },
    });

    const frontendText = await readFile(
      path.join(root, 'packages/frontend/package.json'),
      'utf8',
    );
    expect(frontendText).toContain('\n    "dependencies": {\n');
    expect(frontendText.endsWith('\n')).toBe(true);
    expect(JSON.parse(frontendText)).toMatchObject({
      dependencies: {
        '@example/shared': 'workspace:*',
        tailwindcss: '^3.4.19',
        'caret-lib': '^1.5.0',
      },
      devDependencies: { 'rc-only-latest': '^7.9.2' },
      optionalDependencies: { 'opt-lib': '~1.4.0' },
      peerDependencies: { 'caret-lib': '^1.0.0' },
    });
    expect((await readJson(root, 'packages/backend/package.json')).dependencies).toEqual({
      tailwindcss: '^4.1.0',
      stitchdevkit: 'file:../../vendor/stitchdevkit.tgz',
    });
  });

  test('supports single-package repo, --dry-run, and refuses invalid passport pins before writing', async () => {
    const initial = pkg('single-app', {
      dependencies: { alpha: '^1.0.0', beta: '2.0.0' },
    });
    const root = await writeTree({ 'package.json': initial });
    const registry = makeRegistryFetcher({
      alpha: pkgMeta('1.2.0'),
      beta: pkgMeta('2.5.0'),
    });
    const dryCmds: string[][] = [];
    const dry = await upgradeDependencies({
      cwd: root,
      dryRun: true,
      fetchRegistryMetadata: registry,
      runCommand: makeStubRunner('', dryCmds),
    });
    expect(dry).toMatchObject({
      status: 'ok',
      hasWorkspaces: false,
      manifestsUpdated: [],
    });
    expect([dry.changes.length, dryCmds]).toEqual([2, []]);
    expect(await readFile(path.join(root, 'package.json'), 'utf8')).toBe(initial);
    const applyCmds: string[][] = [];
    const applied = await upgradeDependencies({
      cwd: root,
      fetchRegistryMetadata: registry,
      runCommand: makeStubRunner('', applyCmds),
    });
    expect([applied.status, applyCmds]).toEqual(['ok', [['install'], ['outdated']]]);
    expect((await readJson(root, 'package.json')).dependencies).toEqual({
      alpha: '^1.2.0',
      beta: '2.5.0',
    });
    const invalidRoot = await writeTree({
      'package.json': initial,
      '.passport.json': pinPassport('example/invalid', {
        'packages/ghost:alpha': { range: '^1.0.0', reason: 'Missing' },
      }),
    });
    await expect(
      upgradeDependencies({
        cwd: invalidRoot,
        fetchRegistryMetadata: registry,
        runCommand: makeStubRunner('', []),
      }),
    ).rejects.toThrow(/packages\/ghost/);
    expect(await readFile(path.join(invalidRoot, 'package.json'), 'utf8')).toBe(initial);
  });

  test('outdated stdout parser catches unpinned stable updates and respects workspace-scoped pins', async () => {
    const rows = parseBunOutdatedStdout(
      [
        'bun outdated v1.4.5',
        '│ Package          │ Current │ Update │ Latest       │ Workspace         │',
        '│ \u001b[33mtailwindcss\u001b[0m      │ 3.4.19  │ 3.4.19 │ 4.1.0        │ @example/frontend │',
        '│ tailwindcss      │ 3.4.19  │ 3.4.19 │ 4.1.0        │ @example/backend  │',
        '│ beta-pkg (dev)   │ 1.0.0   │ 1.0.0  │ 2.0.0-beta.1 │ @example/backend  │',
      ].join('\n'),
    );
    expect(rows).toHaveLength(3);
    const evalRoot = await tempRoot('devkit-deps-outdated-');
    const doc = (relDir: string, packageName: string) => ({
      absolutePath: path.join(evalRoot, relDir, 'package.json'),
      relativePath: `${relDir}/package.json`,
      workspaceRelDir: relDir,
      packageName,
      rawText: '{}',
      indent: '  ',
      trailingNewline: true,
      data: {},
    });

    const evaluated = await evaluateOutdatedRows({
      rows,
      pins: { 'packages/frontend:tailwindcss': { range: '^3.4.19', reason: 'Frontend' } },
      manifests: [
        doc('packages/frontend', '@example/frontend'),
        doc('packages/backend', '@example/backend'),
      ],
      metadataCache: new Map([['tailwindcss', pkgMeta('4.1.0')]]),
      fetchRegistryMetadata: makeRegistryFetcher({}),
      registryConfig: { defaultRegistry: DEFAULT_NPM_REGISTRY, scopedRegistries: {} },
    });
    expect(evaluated.exempted).toHaveLength(2);
    expect(evaluated.remainingUnpinnedStable).toEqual([
      {
        packageName: 'tailwindcss',
        section: 'dependencies',
        current: '3.4.19',
        update: '3.4.19',
        latest: '4.1.0',
        workspace: '@example/backend',
      },
    ]);
  });
});

describe('devkit-deps CLI end-to-end', () => {
  test('deps-cli.ts is executable (0755) and --help/-h exits 0 side-effect-free', async () => {
    expect((await stat(DEPS_CLI)).mode & 0o777).toBe(0o755);
    const cwd = await tempRoot('devkit-deps-help-');
    const cli = (...a: string[]) =>
      runProcess([process.execPath, '--no-env-file', DEPS_CLI, ...a], cwd);
    for (const flag of ['--help', '-h']) {
      const res = await cli(flag);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain(
        'Usage: devkit-deps upgrade [--dry-run] [--json] [--cwd <dir>]',
      );
    }
    expect((await cli('unknown')).exitCode).toBe(2);
  });

  test('live end-to-end upgrade with real bun install and bun outdated on single-package, workspace and failing unpinned repos', async () => {
    const registry = startMockNpmRegistry({
      'fixture-core': pkgMeta('1.3.0', vers('1.0.0', '2.0.0-rc.1')),
      'fixture-pinned': pkgMeta('4.0.0', vers('3.4.19')),
      'fixture-deprecated': pkgMeta('1000.0.0', {
        '0.80.0': {},
        '0.88.1': {},
        '1000.0.0': { deprecated: 'Accidental' },
      }),
      'fixture-peer': pkgMeta('2.0.0', vers('1.0.0')),
    });
    try {
      const cacheDir = await tempRoot('devkit-deps-bun-cache-');
      const runCli = (args: string[], cwd: string) =>
        runProcess([process.execPath, '--no-env-file', DEPS_CLI, ...args], cwd, {
          environmentWith: { BUN_INSTALL_CACHE_DIR: cacheDir },
        });
      const npmrc = `registry=${registry.url}\n`;

      const runUpgrade = (cwd: string, ...flags: string[]) =>
        runCli(['upgrade', ...flags, `--cwd=${cwd}`], cwd);
      const expectOkRun = async (cwd: string, hasWorkspaces: boolean) => {
        const res = await runUpgrade(cwd, '--json');
        expect(res.exitCode).toBe(0);
        expect(JSON.parse(res.stdout)).toMatchObject({
          status: 'ok',
          hasWorkspaces,
          remainingUnpinnedStable: [],
        });
      };

      const singleRoot = await writeTree({
        '.npmrc': npmrc,
        'package.json': pkg('fixture-single-app', {
          dependencies: {
            'fixture-core': '^1.0.0',
            'fixture-pinned': '^3.4.19',
            'fixture-deprecated': '^0.80.0',
          },
        }),
        '.passport.json': pinPassport('example/single-app', {
          'fixture-pinned': { range: '^3.4.19', reason: 'Pinned to v3' },
        }),
      });
      const dryRun = await runUpgrade(singleRoot, '--dry-run', '--json');
      expect(dryRun.exitCode).toBe(0);
      expect(JSON.parse(dryRun.stdout).manifestsUpdated).toEqual([]);

      await expectOkRun(singleRoot, false);
      expect((await readJson(singleRoot, 'package.json')).dependencies).toEqual({
        'fixture-core': '^1.3.0',
        'fixture-pinned': '^3.4.19',
        'fixture-deprecated': '^0.88.1',
      });

      const monoRoot = await writeTree({
        '.npmrc': npmrc,
        'package.json': pkg('fixture-mono-root', {
          workspaces: ['packages/*'],
          devDependencies: { 'fixture-core': '1.0.0' },
        }),
        'packages/shared/package.json': pkg('@fixture/shared', {
          peerDependencies: { 'fixture-peer': '^1.0.0' },
        }),
        'packages/web/package.json': pkg('@fixture/web', {
          dependencies: {
            '@fixture/shared': 'workspace:*',
            'fixture-pinned': '^3.4.19',
            'fixture-core': '~1.0.0',
          },
        }),
        '.passport.json': pinPassport('example/mono-app', {
          'packages/web:fixture-pinned': { range: '^3.4.19', reason: 'Workspace pin' },
        }),
      });
      await expectOkRun(monoRoot, true);
      expect(await readJson(monoRoot, 'package.json')).toMatchObject({
        devDependencies: { 'fixture-core': '1.3.0' },
      });
      expect(await readJson(monoRoot, 'packages/shared/package.json')).toMatchObject({
        peerDependencies: { 'fixture-peer': '^1.0.0' },
      });
      expect(await readJson(monoRoot, 'packages/web/package.json')).toMatchObject({
        dependencies: {
          '@fixture/shared': 'workspace:*',
          'fixture-pinned': '^3.4.19',
          'fixture-core': '~1.3.0',
        },
      });

      const failRoot = await writeTree({
        '.npmrc': npmrc,
        'package.json': pkg('fixture-unpinned-fail', {
          dependencies: { 'fixture-core': '>=1.0.0 <1.2.0' },
        }),
      });
      const failRun = await runUpgrade(failRoot);
      expect(failRun.exitCode).toBe(1);
      expect(failRun.stdout).toContain('Remaining unpinned stable updates (1)');
      expect(failRun.stdout).toContain('fixture-core');
    } finally {
      registry.stop();
    }
  }, 60_000);
});
