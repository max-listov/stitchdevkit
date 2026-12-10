import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  type PackageRegistry,
  type StandInPackage,
  startPackageRegistry,
} from '../../../test/fixtures/package-registry.ts';
import { runProcess } from '../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';

/*
 * `devkit-deps` asks the registries `bun install` would ask for the same project: the default and
 * scoped registries and their credentials from `.npmrc` (the user's and the project's),
 * `bunfig.toml` (the user's and the project's) and the environment, in Bun's order. A value it
 * cannot read is a refusal that names it, never a quiet turn to the public registry. Every
 * registry here is a loopback one with no upstream, so the versions each answers are known.
 */

const tempRoot = temporaryRoots({ lifetime: 'file' });
const DEPS_CLI = path.resolve(import.meta.dir, '../src/deps-cli.ts');
const TOKEN = 'loopback-token';

const standIn = (
  name: string,
  latest: string,
  versions: readonly string[],
): StandInPackage => ({
  name,
  distTags: { latest },
  versions: Object.fromEntries(versions.map((version) => [version, {}])),
});

let publicLike: PackageRegistry;
let scoped: PackageRegistry;
let privateOnly: PackageRegistry;
let installCache = '';

beforeAll(async () => {
  publicLike = await startPackageRegistry({
    upstream: null,
    packages: [
      standIn('left-pad', '1.3.0', ['1.0.0', '1.3.0']),
      standIn('@acme/kit', '1.1.0', ['1.0.0', '1.1.0']),
      standIn('alias-target', '3.0.0', ['1.0.0', '3.0.0']),
    ],
  });
  scoped = await startPackageRegistry({
    upstream: null,
    packages: [
      standIn('left-pad', '9.0.0', ['1.0.0', '9.0.0']),
      standIn('@acme/kit', '5.0.0', ['1.0.0', '5.0.0']),
    ],
  });
  privateOnly = await startPackageRegistry({
    upstream: null,
    authorization: `Bearer ${TOKEN}`,
    packages: [standIn('left-pad', '4.0.0', ['1.0.0', '4.0.0'])],
  });
  installCache = await tempRoot('devkit-deps-install-cache-');
});

afterAll(() => {
  for (const registry of [publicLike, scoped, privateOnly]) registry?.close();
});

/** `${NAME}` as `.npmrc` writes a reference to an environment variable. */
function variableReference(name: string): string {
  return ['$', '{', name, '}'].join('');
}

/** `host:port/` of a loopback registry, as `.npmrc` names it in a credential line. */
function hostOf(registry: PackageRegistry): string {
  return `//${new URL(registry.url).host}/`;
}

async function project(files: Readonly<Record<string, string>>) {
  const base = await tempRoot('devkit-deps-registry-');
  const root = path.join(base, 'app');
  const home = path.join(base, 'home');
  await mkdir(home, { recursive: true });
  for (const [relative, text] of Object.entries(files)) {
    const file = relative.startsWith('~/')
      ? path.join(home, relative.slice(2))
      : path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  return { root, home };
}

const manifest = (dependencies: Readonly<Record<string, string>>) =>
  `${JSON.stringify({ name: 'app', private: true, dependencies }, null, 2)}\n`;

async function deps(
  where: { root: string; home: string },
  args: readonly string[],
  environment: Readonly<Record<string, string>> = {},
) {
  return runProcess(
    [process.execPath, '--no-env-file', DEPS_CLI, 'upgrade', ...args],
    where.root,
    {
      environment: {
        PATH: Bun.env.PATH ?? '/usr/bin:/bin',
        HOME: where.home,
        BUN_INSTALL_CACHE_DIR: installCache,
        ...environment,
      },
      timeoutMs: 120_000,
    },
  );
}

async function plannedTargets(
  where: { root: string; home: string },
  environment: Readonly<Record<string, string>> = {},
): Promise<Record<string, string>> {
  const result = await deps(where, ['--dry-run', '--json'], environment);
  if (result.exitCode !== 0)
    throw new Error(`devkit-deps exited ${result.exitCode}\n${result.stderr}`);
  const report: { changes: { packageName: string; to: string }[] } = JSON.parse(
    result.stdout,
  );
  return Object.fromEntries(
    report.changes.map((change) => [change.packageName, change.to]),
  );
}

const BOTH = manifest({ 'left-pad': '^1.0.0', '@acme/kit': '^1.0.0' });

describe('devkit-deps takes the registries bun install takes', () => {
  test('a scope registry in .npmrc', async () => {
    const where = await project({
      'package.json': BOTH,
      '.npmrc': `registry=${publicLike.url}/\n@acme:registry=${scoped.url}/\n`,
    });
    expect(await plannedTargets(where)).toEqual({
      'left-pad': '^1.3.0',
      '@acme/kit': '^5.0.0',
    });
  });

  test('a scope registry in bunfig.toml', async () => {
    const where = await project({
      'package.json': BOTH,
      '.npmrc': `registry=${publicLike.url}/\n`,
      'bunfig.toml': `[install.scopes]\nacme = "${scoped.url}/"\n`,
    });
    expect(await plannedTargets(where)).toEqual({
      'left-pad': '^1.3.0',
      '@acme/kit': '^5.0.0',
    });
  });

  test("the user's .npmrc when the project names no registry", async () => {
    const where = await project({
      'package.json': BOTH,
      '~/.npmrc': `registry=${scoped.url}/\n`,
    });
    expect(await plannedTargets(where)).toEqual({
      'left-pad': '^9.0.0',
      '@acme/kit': '^5.0.0',
    });
  });

  test("the project's bunfig.toml over its .npmrc", async () => {
    const where = await project({
      'package.json': BOTH,
      '.npmrc': `registry=${publicLike.url}/\n`,
      'bunfig.toml': `[install]\nregistry = "${scoped.url}/"\n`,
    });
    expect(await plannedTargets(where)).toEqual({
      'left-pad': '^9.0.0',
      '@acme/kit': '^5.0.0',
    });
  });

  test('a registry token from bunfig.toml and from .npmrc, each taken from the environment', async () => {
    const fromBunfig = await project({
      'package.json': manifest({ 'left-pad': '^1.0.0' }),
      'bunfig.toml': `[install]\nregistry = { url = "${privateOnly.url}/", token = "$DEPS_TOKEN" }\n`,
    });
    expect(await plannedTargets(fromBunfig, { DEPS_TOKEN: TOKEN })).toEqual({
      'left-pad': '^4.0.0',
    });
    const fromNpmrc = await project({
      'package.json': manifest({ 'left-pad': '^1.0.0' }),
      '.npmrc': `registry=${privateOnly.url}/\n${hostOf(privateOnly)}:_authToken=${variableReference('DEPS_TOKEN')}\n`,
    });
    expect(await plannedTargets(fromNpmrc, { DEPS_TOKEN: TOKEN })).toEqual({
      'left-pad': '^4.0.0',
    });
  });
});

describe('devkit-deps refuses a registry value it cannot read', () => {
  test('a registry that names an unset variable is refused by name', async () => {
    const where = await project({
      'package.json': manifest({ 'left-pad': '^1.0.0' }),
      '.npmrc': `registry=${variableReference('DEVKIT_DEPS_UNSET_REGISTRY')}\n`,
    });
    const result = await deps(where, ['--dry-run', '--json']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('DEVKIT_DEPS_UNSET_REGISTRY');
    expect(result.stderr).toContain('.npmrc');
    expect(result.stdout).toBe('');
  });

  test('a token that names an unset variable is refused by name', async () => {
    const where = await project({
      'package.json': manifest({ 'left-pad': '^1.0.0' }),
      'bunfig.toml': `[install]\nregistry = { url = "${privateOnly.url}/", token = "$DEVKIT_DEPS_UNSET_TOKEN" }\n`,
    });
    const result = await deps(where, ['--dry-run', '--json']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('DEVKIT_DEPS_UNSET_TOKEN');
    expect(result.stderr).toContain('bunfig.toml');
  });
});

describe('devkit-deps says why it failed', () => {
  test('a refusal prints the chain of causes, down to the connection', async () => {
    const where = await project({
      'package.json': manifest({ 'left-pad': '^1.0.0' }),
      '.npmrc': 'registry=http://127.0.0.1:1/\n',
    });
    const result = await deps(where, ['--dry-run']);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('left-pad');
    expect(result.stderr).toContain('Unable to connect');
  });
});

describe('devkit-deps leaves no aliased dependency behind', () => {
  test('an npm: alias is upgraded, installed and not reported as an update left over', async () => {
    const where = await project({
      'package.json': manifest({ old: 'npm:alias-target@^1.0.0' }),
      '.npmrc': `registry=${publicLike.url}/\n`,
    });
    const result = await deps(where, ['--json']);
    expect(result.exitCode, result.stderr || result.stdout).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: 'ok',
      remainingUnpinnedStable: [],
    });
    expect(
      JSON.parse(await readFile(path.join(where.root, 'package.json'), 'utf8')),
    ).toMatchObject({ dependencies: { old: 'npm:alias-target@^3.0.0' } });
  }, 300_000);
});

describe('devkit-deps names a dependency it leaves as written', () => {
  test('an aliased compound range bun outdated reports is a remaining update with its reason', async () => {
    const where = await project({
      'package.json': manifest({ cmp: 'npm:left-pad@>=1.0.0 <1.3.0' }),
      '.npmrc': `registry=${publicLike.url}/\n`,
    });
    const result = await deps(where, ['--json']);
    expect(result.exitCode, result.stderr).toBe(1);
    const report: {
      status: string;
      remainingUnpinnedStable: {
        packageName: string;
        registryName: string;
        note?: string;
      }[];
    } = JSON.parse(result.stdout);
    expect(report.status).toBe('outdated-remaining');
    expect(report.remainingUnpinnedStable).toEqual([
      expect.objectContaining({
        packageName: 'cmp',
        registryName: 'left-pad',
        note: expect.stringContaining('compound range'),
      }),
    ]);
  }, 300_000);
});
