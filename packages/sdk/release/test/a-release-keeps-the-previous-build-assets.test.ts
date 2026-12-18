import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { previousBuildAssetsManifestPath } from '../src/contract/previous-build-assets-contract.ts';
import { readPreviousBuildAssetsManifest } from '../src/engine/output-tree-digest.ts';
import { keepPreviousBuildAssets } from '../src/engine/previous-build-assets.ts';
import { nextAppRole } from '../src/managed-application/role-presets.ts';
import {
  type BoundManagedApplicationReleaseInput,
  boundManagedApplicationRelease,
  boundReleaseProject,
} from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();
const PREVIOUS = 'a'.repeat(40);
const OLDER = 'b'.repeat(40);
const CANDIDATE = 'c'.repeat(40);
const ASSETS = 'web/.next/static';
const PROCESS = { name: 'web', outputs: ['web/.next'], previousBuildAssets: [ASSETS] };

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await writeFile(path.join(root, relative), content);
  }
}

/** Every regular file of a tree with its text, so an assertion names the whole tree. */
async function readTree(root: string): Promise<Record<string, string>> {
  const tree: Record<string, string> = {};
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    tree[path.relative(root, file)] = await readFile(file, 'utf8');
  }
  return tree;
}

async function releases(
  previous: Record<string, string>,
  candidate: Record<string, string>,
) {
  const releasesRoot = path.join(
    await tempRoot('devkit-previous-build-assets-'),
    'releases',
  );
  const previousRoot = path.join(releasesRoot, PREVIOUS);
  const releaseRoot = path.join(releasesRoot, CANDIDATE);
  await writeTree(path.join(previousRoot, ASSETS), previous);
  await writeTree(path.join(releaseRoot, ASSETS), candidate);
  return { releasesRoot, previousRoot, releaseRoot };
}

describe('a release keeps the assets of the previous build for one more build', () => {
  test('copies only the files of the previous build the new one lacks, with a manifest naming them', async () => {
    const roots = await releases(
      {
        'chunks/old-page.js': 'old page',
        'chunks/shared.js': 'shared before',
        'css/old.css': 'old css',
      },
      { 'chunks/new-page.js': 'new page', 'chunks/shared.js': 'shared after' },
    );
    const kept = await keepPreviousBuildAssets({
      processes: [PROCESS],
      releaseRoot: roots.releaseRoot,
      releasesRoot: roots.releasesRoot,
      previousSha: PREVIOUS,
      previousRoots: {},
      builtOutputs: ['web/.next'],
    });
    expect(kept).toEqual([
      {
        assets: ASSETS,
        from: PREVIOUS,
        files: 2,
        bytes: 'old page'.length + 'old css'.length,
        notFiles: 0,
      },
    ]);
    const candidateAssets = path.join(roots.releaseRoot, ASSETS);
    expect(await readTree(candidateAssets)).toEqual({
      'chunks/new-page.js': 'new page',
      'chunks/old-page.js': 'old page',
      'chunks/shared.js': 'shared after',
      'css/old.css': 'old css',
    });
    expect(await readPreviousBuildAssetsManifest(candidateAssets)).toEqual({
      schema: 'previous-build-assets/v1',
      from: PREVIOUS,
      files: [
        { path: 'chunks/old-page.js', sha256: sha256('old page'), bytes: 8 },
        { path: 'css/old.css', sha256: sha256('old css'), bytes: 7 },
      ],
    });
    /* The manifest sits beside the directory the server answers from, inside the same output. */
    expect(previousBuildAssetsManifestPath(candidateAssets)).toBe(
      path.join(roots.releaseRoot, 'web/.next/static.previous-build.json'),
    );
    expect((await stat(path.join(candidateAssets, 'css'))).mode & 0o777).toBe(0o755);
  });

  test('the next release takes the previous build own files, not the ones it inherited', async () => {
    const roots = await releases(
      { 'chunks/second.js': 'second build', 'chunks/first.js': 'first build' },
      { 'chunks/third.js': 'third build' },
    );
    await writeFile(
      previousBuildAssetsManifestPath(path.join(roots.previousRoot, ASSETS)),
      JSON.stringify({
        schema: 'previous-build-assets/v1',
        from: OLDER,
        files: [{ path: 'chunks/first.js', sha256: sha256('first build'), bytes: 11 }],
      }),
    );
    await keepPreviousBuildAssets({
      processes: [PROCESS],
      releaseRoot: roots.releaseRoot,
      releasesRoot: roots.releasesRoot,
      previousSha: PREVIOUS,
      previousRoots: {},
      builtOutputs: ['web/.next'],
    });
    expect(await readTree(path.join(roots.releaseRoot, ASSETS))).toEqual({
      'chunks/second.js': 'second build',
      'chunks/third.js': 'third build',
    });
    expect(
      (await readPreviousBuildAssetsManifest(path.join(roots.releaseRoot, ASSETS)))
        ?.files,
    ).toEqual([{ path: 'chunks/second.js', sha256: sha256('second build'), bytes: 12 }]);
  });

  test('a release with no serving predecessor, an output it did not build, or no such directory keeps nothing', async () => {
    const roots = await releases({ 'chunks/old.js': 'old' }, { 'chunks/new.js': 'new' });
    const base = {
      processes: [PROCESS],
      releaseRoot: roots.releaseRoot,
      releasesRoot: roots.releasesRoot,
      previousRoots: {},
    };
    expect(
      await keepPreviousBuildAssets({
        ...base,
        previousSha: null,
        builtOutputs: ['web/.next'],
      }),
    ).toEqual([]);
    /* An output carried over from the serving release is that build, kept as it is. */
    expect(
      await keepPreviousBuildAssets({ ...base, previousSha: PREVIOUS, builtOutputs: [] }),
    ).toEqual([]);
    expect(await readTree(path.join(roots.releaseRoot, ASSETS))).toEqual({
      'chunks/new.js': 'new',
    });
    expect(
      await keepPreviousBuildAssets({
        ...base,
        processes: [{ ...PROCESS, previousBuildAssets: ['web/.next/absent'] }],
        previousSha: PREVIOUS,
        builtOutputs: ['web/.next'],
      }),
    ).toEqual([]);
    expect(
      await lstat(
        previousBuildAssetsManifestPath(path.join(roots.releaseRoot, ASSETS)),
      ).catch(() => null),
    ).toBeNull();
  });

  test('reads the previous files where the serving release ran the process, and refuses a root outside the releases', async () => {
    const roots = await releases(
      { 'chunks/unused.js': 'not served' },
      { 'chunks/new.js': 'new' },
    );
    const olderRoot = path.join(roots.releasesRoot, OLDER);
    await writeTree(path.join(olderRoot, ASSETS), {
      'chunks/bound.js': 'served by binding',
    });
    await keepPreviousBuildAssets({
      processes: [PROCESS],
      releaseRoot: roots.releaseRoot,
      releasesRoot: roots.releasesRoot,
      previousSha: PREVIOUS,
      previousRoots: { web: olderRoot },
      builtOutputs: ['web/.next'],
    });
    expect(await readTree(path.join(roots.releaseRoot, ASSETS))).toEqual({
      'chunks/bound.js': 'served by binding',
      'chunks/new.js': 'new',
    });
    expect(
      (await readPreviousBuildAssetsManifest(path.join(roots.releaseRoot, ASSETS)))?.from,
    ).toBe(OLDER);
    await expect(
      keepPreviousBuildAssets({
        processes: [PROCESS],
        releaseRoot: roots.releaseRoot,
        releasesRoot: roots.releasesRoot,
        previousSha: PREVIOUS,
        previousRoots: {
          web: path.join(path.dirname(roots.releasesRoot), 'elsewhere', OLDER),
        },
        builtOutputs: ['web/.next'],
      }),
    ).rejects.toThrow('previous-build-assets-root-outside-releases');
  });

  test('a link in the previous build is not carried, and a resumed preparation inherits the same files once', async () => {
    const roots = await releases({ 'chunks/old.js': 'old' }, { 'chunks/new.js': 'new' });
    const outside = path.join(path.dirname(roots.releasesRoot), 'outside.txt');
    await writeFile(outside, 'outside the release');
    await symlink(outside, path.join(roots.previousRoot, ASSETS, 'chunks/link.js'));
    const input = {
      processes: [PROCESS],
      releaseRoot: roots.releaseRoot,
      releasesRoot: roots.releasesRoot,
      previousSha: PREVIOUS,
      previousRoots: {},
      builtOutputs: ['web/.next'],
    };
    const first = await keepPreviousBuildAssets(input);
    expect(first.map((one) => [one.files, one.notFiles])).toEqual([[1, 1]]);
    const second = await keepPreviousBuildAssets(input);
    expect(second).toEqual(first);
    expect(await readTree(path.join(roots.releaseRoot, ASSETS))).toEqual({
      'chunks/new.js': 'new',
      'chunks/old.js': 'old',
    });
    expect(
      await lstat(path.join(roots.releaseRoot, ASSETS, 'chunks/link.js')).catch(
        () => null,
      ),
    ).toBeNull();
  });

  test('a manifest that cannot be read refuses instead of passing inherited files on as the build own', async () => {
    const roots = await releases({ 'chunks/old.js': 'old' }, { 'chunks/new.js': 'new' });
    await writeFile(
      previousBuildAssetsManifestPath(path.join(roots.previousRoot, ASSETS)),
      '{"schema":"previous-build-assets/v1","from":"not-a-sha","files":[]}',
    );
    await expect(
      keepPreviousBuildAssets({
        processes: [PROCESS],
        releaseRoot: roots.releaseRoot,
        releasesRoot: roots.releasesRoot,
        previousSha: PREVIOUS,
        previousRoots: {},
        builtOutputs: ['web/.next'],
      }),
    ).rejects.toThrow('previous-build-assets-manifest-unreadable');
  });
});

const SYSTEMD: BoundManagedApplicationReleaseInput['application']['runtime'] = {
  runtimeRoot: '/srv/shop',
  environmentFile: '/etc/shop/prod.env',
  launcher: '/usr/local/bin/bun',
  user: 'shop',
  group: 'shop',
};

describe('a Next.js role declares the directory it serves its static assets from', () => {
  test('nextAppRole keeps .next/static, the standalone copy beside server.js, or what it is told', () => {
    expect(nextAppRole({ id: 'web', dir: 'apps/web' }).previousBuildAssets).toEqual([
      'apps/web/.next/static',
    ]);
    expect(nextAppRole({ id: 'web' }).previousBuildAssets).toEqual(['.next/static']);
    expect(
      nextAppRole({ id: 'web', dir: 'apps/web', standalone: true }).previousBuildAssets,
    ).toEqual(['apps/web/.next/standalone/.next/static']);
    expect(
      nextAppRole({ id: 'web', dir: 'apps/web', previousBuildAssets: [] })
        .previousBuildAssets,
    ).toBeUndefined();
    /* A build placed elsewhere is not refused for a default it never asked for. */
    expect(
      nextAppRole({ id: 'web', dir: 'apps/web', outputs: ['apps/web/dist'] })
        .previousBuildAssets,
    ).toBeUndefined();
  });

  test('the declaration reaches the release process of the role', () => {
    const release = boundManagedApplicationRelease({
      application: {
        id: 'shop',
        runtime: SYSTEMD,
        scripts: { check: 'check', test: 'test', lifecycle: 'lifecycle' },
        resourceBudget: { memoryMb: 512, cpuPercent: 100 },
        roles: [nextAppRole({ id: 'web', dir: 'apps/web', unit: 'shop-web.service' })],
      },
      project: {
        branch: 'main',
        sshHost: 'release-host.example.invalid',
        stateDirectories: ['data', 'logs', 'runtime'],
        runtimeErrorSignals: { errorLog: [], combinedLog: ['"level":"error"'] },
      },
    });
    expect(
      release.project.processes.map((process) => [
        process.name,
        process.outputs,
        process.previousBuildAssets,
      ]),
    ).toEqual([['shop-web', ['apps/web/.next'], ['apps/web/.next/static']]]);
  });

  test('a directory outside the process outputs or over its runtime state is refused by name', async () => {
    const fixture = await createReleaseFixture();
    const fixtureProcess = fixture.project.processes.at(0);
    if (!fixtureProcess) throw new Error('Fixture process is required');
    const declare = (process: typeof fixtureProcess) =>
      boundReleaseProject({ ...fixture.project, processes: [process] });
    expect(() =>
      declare({ ...fixtureProcess, previousBuildAssets: ['site/_assets'] }),
    ).toThrow(
      'previous build assets must be nested inside a process output: site/_assets',
    );
    expect(() =>
      declare({
        ...fixtureProcess,
        outputs: ['build-output', 'site'],
        runtimeStatePaths: ['site/_assets/cache'],
        previousBuildAssets: ['site/_assets'],
      }),
    ).toThrow(
      'previous build assets cannot overlap runtime state: site/_assets, site/_assets/cache',
    );
    expect(
      declare({
        ...fixtureProcess,
        outputs: ['build-output', 'site'],
        previousBuildAssets: ['site/_assets'],
      }).processes[0]?.previousBuildAssets,
    ).toEqual(['site/_assets']);
  });
});
