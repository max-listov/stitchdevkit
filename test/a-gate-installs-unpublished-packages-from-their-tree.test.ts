import { describe, expect, test } from 'bun:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { treePackages, withTreePackages } from '../scripts/gate-tree-packages.ts';
import { releasePreflightRefusal } from '../scripts/release.ts';
import {
  minimalPackageArchive,
  startPackageRegistry,
} from './fixtures/package-registry.ts';
import { requireProcess } from './fixtures/run-process.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const roots = temporaryRoots();

/** A checkout that pins `family-kit` and takes it from an archive of `archived`. */
async function checkout(pinned: string, archived: string | null): Promise<string> {
  const root = await roots('gate-tree-packages-');
  await mkdir(path.join(root, 'packages/sdk'), { recursive: true });
  const archive = path.join(root, 'family-kit.tgz');
  if (archived !== null)
    await writeFile(archive, minimalPackageArchive('family-kit', archived));
  await writeFile(
    path.join(root, 'package.json'),
    JSON.stringify({
      version: '1.2.3',
      overrides:
        archived === null ? { zod: '4.0.0' } : { 'family-kit': 'file:family-kit.tgz' },
    }),
  );
  await writeFile(
    path.join(root, 'packages/sdk/package.json'),
    JSON.stringify({ dependencies: { 'family-kit': pinned } }),
  );
  return root;
}

describe('a package taken from its tree', () => {
  test('is the `file:` entry of the overrides, and only in the version the package pins', async () => {
    const root = await checkout('1.0.0', '1.0.0');
    expect(await treePackages(root)).toEqual([
      {
        name: 'family-kit',
        version: '1.0.0',
        archivePath: path.join(root, 'family-kit.tgz'),
      },
    ]);
    expect(await treePackages(await checkout('1.0.0', null))).toEqual([]);
    await expect(treePackages(await checkout('1.0.0', '1.1.0'))).rejects.toThrow(
      'gate-tree-package-version',
    );
  });

  test('is what a project installs under the pinned version, and its other versions stay', async () => {
    const root = await checkout('1.0.0', '1.0.0');
    const npm = await startPackageRegistry({
      packages: [
        {
          name: 'family-kit',
          versions: { '0.9.0': {}, '1.0.0': { tarball: 'missing' } },
          distTags: { latest: '1.0.0' },
        },
      ],
      upstream: null,
    });
    try {
      const run = await startPackageRegistry({
        overlays: await treePackages(root),
        upstream: npm.url,
      });
      const project = path.join(root, 'project');
      await mkdir(project);
      await writeFile(path.join(project, '.npmrc'), `registry=${run.url}/\n`);
      await writeFile(
        path.join(project, 'package.json'),
        JSON.stringify({
          dependencies: { 'family-kit': '1.0.0', older: 'npm:family-kit@0.9.0' },
        }),
      );
      try {
        await requireProcess([process.execPath, 'install'], project, {
          environmentWith: { BUN_INSTALL_CACHE_DIR: path.join(root, 'cache') },
        });
      } finally {
        run.close();
      }
      const installed = async (name: string) =>
        JSON.parse(
          await readFile(
            path.join(project, 'node_modules', name, 'package.json'),
            'utf8',
          ),
        );
      /* npm names 1.0.0 and has no bytes for it: what was installed came from the tree. */
      expect(await installed('family-kit')).toMatchObject({ version: '1.0.0' });
      expect(await installed('older')).toMatchObject({ version: '0.9.0' });
    } finally {
      npm.close();
    }
  });

  test('keeps what the archive says of its peers, so an optional one is not installed', async () => {
    const root = await checkout('1.0.0', '1.0.0');
    const archives = path.join(root, 'archives');
    await mkdir(path.join(archives, 'package'), { recursive: true });
    const manifest = {
      name: 'family-kit',
      version: '1.0.0',
      peerDependencies: { heavy: '1.0.0' },
      peerDependenciesMeta: { heavy: { optional: true } },
    };
    await writeFile(
      path.join(archives, 'package/package.json'),
      JSON.stringify(manifest),
    );
    await requireProcess(
      ['tar', '-czf', path.join(root, 'family-kit.tgz'), 'package'],
      archives,
    );
    const npm = await startPackageRegistry({
      packages: [
        { name: 'family-kit', versions: { '1.0.0': {} }, distTags: { latest: '1.0.0' } },
      ],
      upstream: null,
    });
    const run = await startPackageRegistry({
      overlays: await treePackages(root),
      upstream: npm.url,
    });
    try {
      const document = await (await fetch(`${run.url}/family-kit`)).json();
      expect(document.versions['1.0.0']).toMatchObject(manifest);
    } finally {
      run.close();
      npm.close();
    }
  });

  test('names the registry for the stages, and a checkout without one changes nothing', async () => {
    const said: string[] = [];
    const within = async (root: string) =>
      await withTreePackages(
        { root, scratchRoot: root, report: (line) => said.push(line) },
        async (environment) => environment,
      );
    expect(await within(await checkout('1.0.0', null))).toEqual({});
    expect(said).toEqual([]);
    const root = await checkout('1.0.0', '1.0.0');
    const environment = await within(root);
    const configuration = environment.NPM_CONFIG_USERCONFIG ?? '';
    expect(configuration).toBe(path.join(environment.XDG_CONFIG_HOME ?? '', '.npmrc'));
    expect(await readFile(configuration, 'utf8')).toBe(
      `registry=${environment.DEVKIT_TEST_NPM_REGISTRY}/\n`,
    );
    expect(said).toHaveLength(1);
  });

  test('stops a release before its first stage', async () => {
    const publisher = async () => ({});
    expect(
      await releasePreflightRefusal({
        version: '1.2.3',
        root: await checkout('1.0.0', '1.0.0'),
        publisher,
      }),
    ).toContain('release-package-not-published: family-kit 1.0.0');
    expect(
      await releasePreflightRefusal({
        version: '1.2.3',
        root: await checkout('1.0.0', null),
        publisher,
      }),
    ).toBeNull();
  });
});
