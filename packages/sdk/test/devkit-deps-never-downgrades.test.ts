import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../test/fixtures/temp-root.ts';
import type {
  RegistryMetadataFetcher,
  RegistryPackageMetadata,
} from '../src/deps/stable-registry.ts';
import { upgradeDependencies } from '../src/deps/upgrade.ts';

/*
 * What `devkit-deps upgrade` plans for a dependency, judged from the plan alone (`--dry-run`): the
 * version it writes is never below the one the project has, the form of the range it rewrites is
 * the form it found, and an aliased dependency is upgraded under its alias.
 */

const tempRoot = temporaryRoots();

type Versions = Readonly<Record<string, { deprecated?: string }>>;

function metadata(latest: string, versions: Versions): RegistryPackageMetadata {
  return { 'dist-tags': { latest }, versions };
}

function catalogFetcher(
  catalog: Readonly<Record<string, RegistryPackageMetadata>>,
): RegistryMetadataFetcher {
  return async (packageName) => {
    const entry = catalog[packageName];
    if (entry === undefined) throw new Error(`unexpected lookup: ${packageName}`);
    return entry;
  };
}

async function project(files: Readonly<Record<string, unknown>>): Promise<string> {
  const root = await tempRoot('devkit-deps-plan-');
  for (const [relative, content] of Object.entries(files)) {
    const file = path.join(root, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`,
    );
  }
  return root;
}

/** A `bun.lock` that resolves each `name` of the root manifest to `version`. */
function lockfile(
  dependencies: Readonly<Record<string, string>>,
  resolved: Readonly<Record<string, string>>,
): string {
  return `${JSON.stringify(
    {
      lockfileVersion: 1,
      workspaces: { '': { name: 'app', dependencies } },
      packages: Object.fromEntries(
        Object.entries(resolved).map(([name, version]) => [
          name,
          [`${name}@${version}`, '', {}, 'sha512-AAAA'],
        ]),
      ),
    },
    null,
    2,
  )}\n`;
}

async function plan(
  dependencies: Readonly<Record<string, string>>,
  catalog: Readonly<Record<string, RegistryPackageMetadata>>,
  extra: Readonly<Record<string, unknown>> = {},
) {
  const root = await project({
    'package.json': { name: 'app', private: true, dependencies },
    ...extra,
  });
  return upgradeDependencies({
    cwd: root,
    dryRun: true,
    fetchRegistryMetadata: catalogFetcher(catalog),
  });
}

function changeOf(
  result: Awaited<ReturnType<typeof upgradeDependencies>>,
  packageName: string,
) {
  return result.changes.find((change) => change.packageName === packageName);
}

describe('devkit-deps never plans a version below the current one', () => {
  test('a prerelease pin above the latest stable release keeps its version', async () => {
    const result = await plan(
      { next: '^8.0.0-rc.2' },
      {
        next: metadata('7.5.0', { '7.5.0': {}, '8.0.0-rc.1': {}, '8.0.0-rc.2': {} }),
      },
    );
    expect(changeOf(result, 'next')).toBeUndefined();
  });

  test('a stable pin above the latest tag keeps its version', async () => {
    const result = await plan(
      { ahead: '^3.0.0' },
      { ahead: metadata('2.9.0', { '2.9.0': {}, '3.0.0': {} }) },
    );
    expect(changeOf(result, 'ahead')).toBeUndefined();
  });

  test('the locked version, not the floor of the range, is the version to pass', async () => {
    const dependencies = { lib: '^1.0.0' };
    const result = await plan(
      dependencies,
      { lib: metadata('1.3.0', { '1.0.0': {}, '1.3.0': {}, '1.4.0': {} }) },
      { 'bun.lock': lockfile(dependencies, { lib: '1.4.0' }) },
    );
    expect(changeOf(result, 'lib')).toBeUndefined();
  });
});

describe('devkit-deps keeps the form of the range it rewrites', () => {
  test('a major-only and an x-range stay a major-only and an x-range', async () => {
    const versions = { '1.4.0': {}, '2.3.1': {} };
    const result = await plan(
      { major: '1', xrange: '1.x', minor: '1.4.x', tilde: '~1.4' },
      {
        major: metadata('2.3.1', versions),
        xrange: metadata('2.3.1', versions),
        minor: metadata('2.3.1', versions),
        tilde: metadata('2.3.1', versions),
      },
    );
    expect(
      Object.fromEntries(result.changes.map((change) => [change.packageName, change.to])),
    ).toEqual({ major: '2', xrange: '2.x', minor: '2.3.x', tilde: '~2.3' });
  });
});

describe('devkit-deps upgrades an aliased dependency under its alias', () => {
  test('an npm: alias is planned from the package it names', async () => {
    const result = await plan(
      { pad: 'npm:left-pad@^1.0.0' },
      { 'left-pad': metadata('1.3.0', { '1.0.0': {}, '1.3.0': {} }) },
    );
    expect(changeOf(result, 'pad')?.to).toBe('npm:left-pad@^1.3.0');
  });
});
