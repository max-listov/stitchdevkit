import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { link, mkdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type PreviousBuildAssetsManifest,
  previousBuildAssetsManifestPath,
} from '../src/contract/previous-build-assets-contract.ts';
import { hashOutputTrees } from '../src/engine/candidate.ts';
import {
  hashOutputWithPreviousBuildAssets,
  readPreviousBuildAssetsManifest,
} from '../src/engine/output-tree-digest.ts';
import {
  keepPreviousBuildAssets,
  withdrawEarlierPreviousBuildAssets,
} from '../src/engine/previous-build-assets.ts';
import {
  reconciledProductOutputKey,
  withHostAppProductRelease,
} from '../src/host-apps/product-release.ts';
import { resolveProductReleaseOutputDigests } from '../src/host-apps/product-release-digests.ts';
import { readRetainedPreviousBuildAssetRecord } from '../src/runtime/generation-read.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import {
  buildManifestAndRow,
  buildSealedGeneration,
  CountingCache,
} from './fixtures/product-release-reconcile-fixture.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();
const PREV = 'a'.repeat(40);
const CURR = 'b'.repeat(40);
const DECL = 'c'.repeat(64);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

async function writeTree(root: string, files: Record<string, string>): Promise<void> {
  for (const [relative, content] of Object.entries(files)) {
    const target = path.join(root, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
}

async function writeManifest(
  assetsDir: string,
  from: string,
  files: Record<string, string>,
): Promise<string> {
  const manifest: PreviousBuildAssetsManifest = {
    schema: 'previous-build-assets/v1',
    from,
    files: Object.entries(files)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([file, content]) => ({
        path: file,
        sha256: sha256(content),
        bytes: Buffer.byteLength(content),
      })),
  };
  const file = previousBuildAssetsManifestPath(assetsDir);
  await writeFile(file, `${JSON.stringify(manifest, null, 2)}\n`);
  return file;
}

const sealedGeneration = (
  input: Omit<Parameters<typeof buildSealedGeneration>[0], 'sha' | 'declarationDigest'>,
) => buildSealedGeneration({ ...input, sha: CURR, declarationDigest: DECL });

const makeManifestAndRow = (
  input: Omit<Parameters<typeof buildManifestAndRow>[0], 'sha' | 'fallbackDigest'>,
) => buildManifestAndRow({ ...input, sha: CURR, fallbackDigest: DECL });

describe('host-apps previousBuildAssets edge cases and validator regressions', () => {
  test('exercises legacy cache hit/miss, manifest rename, non-tautological {}, additive generation keys, and shared-output aggregation', async () => {
    const root = await tempRoot('devkit-pba-edges-');
    const runtimeRoot = path.join(root, 'runtime');
    const stateRoot = path.join(runtimeRoot, 'state');
    const releaseRoot = path.join(runtimeRoot, 'releases', CURR);
    await writeTree(path.join(releaseRoot, 'site'), {
      'index.js': 'own',
      'a/own-a.js': 'a',
      'b/own-b.js': 'b',
      'cache/tmp.txt': 'ignored',
    });
    const built = (
      await hashOutputTrees(releaseRoot, ['site'], { runtimeStatePaths: ['site/cache'] })
    ).site;
    if (!built) throw new Error('built digest required');
    await writeTree(path.join(releaseRoot, 'site/a'), { 'old.js': 'old-a' });
    const manifestA = await writeManifest(path.join(releaseRoot, 'site/a'), PREV, {
      'old.js': 'old-a',
    });
    const served = (
      await hashOutputTrees(releaseRoot, ['site'], { runtimeStatePaths: ['site/cache'] })
    ).site;
    if (!served) throw new Error('served digest required');

    const generations = {
      web: sealedGeneration({
        releaseRoot,
        stateRoot,
        name: 'web',
        previousBuildAssets: ['site/a'],
        extra: { futureAdditiveField: 'ok' },
      }),
      worker: sealedGeneration({
        releaseRoot,
        stateRoot,
        name: 'worker',
        previousBuildAssets: ['site/b'],
        runtimeStatePaths: ['site/cache'],
      }),
    };
    const metaPath = path.join(releaseRoot, '.release.json');
    await writeFile(
      metaPath,
      JSON.stringify({ sha: CURR, previousSha: PREV, runtimeGenerations: generations }),
    );
    const { manifest, row } = makeManifestAndRow({
      releaseRoot,
      builtDigests: [built],
      servedDigest: served,
    });
    const runtimeRoots = new Map([['demo/primary/production', runtimeRoot]]);
    const cache = new CountingCache();
    const resolve = (
      targetRow = row,
      targetManifest = manifest,
      targetCache: CountingCache | undefined = cache,
    ) =>
      resolveProductReleaseOutputDigests({
        rows: [targetRow],
        manifests: [targetManifest],
        runtimeRoots,
        cache: targetCache,
      });

    // Cold legacy walk -> miss + reconcile; second call -> warm cache hit.
    const first = await resolve();
    expect(first.has(reconciledProductOutputKey(row.identity, releaseRoot))).toBe(true);
    expect(
      withHostAppProductRelease(row, [manifest], first).productRelease?.version,
    ).toBe('1.0.0');
    expect({ hits: cache.hits, misses: cache.misses }).toEqual({ hits: 0, misses: 1 });
    await resolve();
    expect({ hits: cache.hits, misses: cache.misses }).toEqual({ hits: 1, misses: 1 });

    // Non-tautological {} and { other } on the same disk-backed release disable fallback.
    await writeFile(
      metaPath,
      JSON.stringify({
        sha: CURR,
        previousSha: PREV,
        previousBuildAssetDigests: {},
        runtimeGenerations: generations,
      }),
    );
    expect((await resolve(row, manifest, undefined)).size).toBe(0);
    await writeFile(
      metaPath,
      JSON.stringify({
        sha: CURR,
        previousSha: PREV,
        previousBuildAssetDigests: {
          other: { builtDigest: built, servedDigest: served },
        },
        runtimeGenerations: generations,
      }),
    );
    expect((await resolve(row, manifest, undefined)).size).toBe(0);

    // Omitting previousSha on legacy metadata fails closed; malformed map & missing .release.json fail closed.
    await writeFile(
      metaPath,
      JSON.stringify({ sha: CURR, runtimeGenerations: generations }),
    );
    expect((await resolve(row, manifest, undefined)).size).toBe(0);
    await writeFile(
      metaPath,
      JSON.stringify({
        sha: CURR,
        previousBuildAssetDigests: null,
      }),
    );
    expect((await resolve(row, manifest, undefined)).size).toBe(0);
    await rm(metaPath);
    expect(await readRetainedPreviousBuildAssetRecord(releaseRoot)).toBeNull();

    // Restore legacy metadata: hardlinked .release.json fails closed; fresh file re-warms cache.
    await writeFile(
      metaPath,
      JSON.stringify({ sha: CURR, previousSha: PREV, runtimeGenerations: generations }),
    );
    const hardlink = path.join(root, 'meta-hardlink.json');
    await link(metaPath, hardlink);
    expect((await resolve(row, manifest, undefined)).size).toBe(0);
    await rm(hardlink);
    await resolve();
    const hitsAfterWarm = cache.hits;
    const missesAfterWarm = cache.misses;

    // Touching .release.json misses warm cache.
    const future = new Date(Date.now() + 60_000);
    await utimes(metaPath, future, future);
    await resolve();
    expect(cache.misses).toBe(missesAfterWarm + 1);
    expect(cache.hits).toBe(hitsAfterWarm);

    // Appearing second manifest misses warm cache and degrades (bindingDigest unchanged).
    await writeTree(path.join(releaseRoot, 'site/b'), { 'old-b.js': 'old-b' });
    const manifestB = await writeManifest(path.join(releaseRoot, 'site/b'), PREV, {
      'old-b.js': 'old-b',
    });
    expect((await resolve()).size).toBe(0);
    await rm(manifestB);
    await rm(path.join(releaseRoot, 'site/b/old-b.js'));

    // Re-warm, then rename manifestA -> manifestB: path-prefixed fingerprint misses and degrades.
    await resolve();
    await rename(manifestA, manifestB);
    expect((await resolve()).size).toBe(0);

    // Multi-artifact publication where artifact[0] matches verbatim skips reading .release.json.
    await rm(metaPath);
    const multi = makeManifestAndRow({
      releaseRoot,
      builtDigests: [served, built],
      servedDigest: served,
    });
    expect((await resolve(multi.row, multi.manifest, undefined)).size).toBe(0);
    expect(withHostAppProductRelease(multi.row, [multi.manifest]).state).toBe('running');
  });

  test('blocks symlinked releases/ and releases/<sha>, trailing slash, symlinked assets parent, hardlinked manifest, and mid-flight abort', async () => {
    const root = await tempRoot('devkit-pba-links-');
    const external = path.join(root, 'external', CURR);
    await mkdir(external, { recursive: true });
    await writeFile(
      path.join(external, '.release.json'),
      JSON.stringify({
        sha: CURR,
        previousBuildAssetDigests: {
          site: { builtDigest: DECL, servedDigest: 'd'.repeat(64) },
        },
      }),
    );
    const check = (runtimeRoot: string, releaseRoot: string) => {
      const { manifest, row } = makeManifestAndRow({
        releaseRoot,
        builtDigests: [DECL],
        servedDigest: 'd'.repeat(64),
      });
      return resolveProductReleaseOutputDigests({
        rows: [row],
        manifests: [manifest],
        runtimeRoots: new Map([['demo/primary/production', runtimeRoot]]),
      });
    };

    // Symlinked releases/ directory.
    const rt1 = path.join(root, 'rt1');
    await mkdir(rt1, { recursive: true });
    await symlink(path.join(root, 'external'), path.join(rt1, 'releases'));
    expect((await check(rt1, path.join(rt1, 'releases', CURR))).size).toBe(0);

    // Symlinked releases/<sha> directory.
    const rt2 = path.join(root, 'rt2');
    await mkdir(path.join(rt2, 'releases'), { recursive: true });
    await symlink(external, path.join(rt2, 'releases', CURR));
    expect((await check(rt2, path.join(rt2, 'releases', CURR))).size).toBe(0);

    // Trailing slash on canonical releaseRoot.
    const rt3 = path.join(root, 'rt3');
    const realRel = path.join(rt3, 'releases', CURR);
    await mkdir(realRel, { recursive: true });
    await writeFile(
      path.join(realRel, '.release.json'),
      JSON.stringify({
        sha: CURR,
        previousBuildAssetDigests: {
          site: { builtDigest: DECL, servedDigest: 'd'.repeat(64) },
        },
      }),
    );
    expect((await check(rt3, realRel)).size).toBe(1);
    expect((await check(rt3, `${realRel}/`)).size).toBe(0);

    // Symlinked assets parent in legacy pre-check fails closed.
    const rt4 = path.join(root, 'rt4');
    const rel4 = path.join(rt4, 'releases', CURR);
    const outsideSub = path.join(root, 'outside-sub');
    await writeTree(path.join(outsideSub, '_assets'), { 'old.js': 'x' });
    await writeManifest(path.join(outsideSub, '_assets'), PREV, { 'old.js': 'x' });
    await mkdir(path.join(rel4, 'site'), { recursive: true });
    await symlink(outsideSub, path.join(rel4, 'site/sub'));
    const gen4 = {
      web: sealedGeneration({
        releaseRoot: rel4,
        stateRoot: path.join(rt4, 'state'),
        name: 'web',
        previousBuildAssets: ['site/sub/_assets'],
      }),
    };
    await writeFile(
      path.join(rel4, '.release.json'),
      JSON.stringify({ sha: CURR, previousSha: PREV, runtimeGenerations: gen4 }),
    );
    expect((await check(rt4, rel4)).size).toBe(0);

    // Hardlinked manifest, directory manifest, wrong byte count, non-canonical path before filter, and abort.
    const dir = path.join(root, 'prim');
    await writeTree(path.join(dir, 'site/_assets'), { 'a.js': 'abc' });
    const mf = await writeManifest(path.join(dir, 'site/_assets'), PREV, {
      'a.js': 'abc',
    });
    const mfLink = path.join(root, 'mf-link.json');
    await link(mf, mfLink);
    await expect(
      readPreviousBuildAssetsManifest(path.join(dir, 'site/_assets')),
    ).rejects.toThrow('previous-build-assets-manifest-unreadable');
    await rm(mfLink);

    await writeFile(
      mf,
      JSON.stringify({
        schema: 'previous-build-assets/v1',
        from: PREV,
        files: [{ path: 'a.js', sha256: sha256('abc'), bytes: 99 }],
      }),
    );
    await expect(
      hashOutputWithPreviousBuildAssets({
        root: dir,
        output: 'site',
        runtimeStatePaths: [],
        previousBuildAssets: ['site/_assets'],
      }),
    ).rejects.toThrow('previous-build-assets-file-mismatch');

    await expect(
      hashOutputWithPreviousBuildAssets({
        root: dir,
        output: 'site',
        runtimeStatePaths: [],
        previousBuildAssets: ['./site/_assets'],
      }),
    ).rejects.toThrow('previous-build-assets-path-invalid');

    const controller = new AbortController();
    await writeManifest(path.join(dir, 'site/_assets'), PREV, { 'a.js': 'abc' });
    let calls = 0;
    await expect(
      hashOutputWithPreviousBuildAssets({
        root: dir,
        output: 'site',
        runtimeStatePaths: [],
        previousBuildAssets: ['site/_assets'],
        assertContinue: () => {
          calls += 1;
          if (calls === 2) controller.abort(new Error('mid-walk-abort'));
          controller.signal.throwIfAborted();
        },
      }),
    ).rejects.toThrow('mid-walk-abort');

    await rm(mf);
    await mkdir(mf);
    await expect(
      readPreviousBuildAssetsManifest(path.join(dir, 'site/_assets')),
    ).rejects.toThrow('previous-build-assets-manifest-unreadable');
  });

  test('preserves valid POSIX filenames, validates normalized/cross-process collisions, and uses longest enclosing output on withdraw', async () => {
    const root = await tempRoot('devkit-pba-posix-');
    const releasesRoot = path.join(root, 'releases');
    const prevRoot = path.join(releasesRoot, PREV);
    const currRoot = path.join(releasesRoot, CURR);
    await writeTree(path.join(prevRoot, 'site/static'), {
      ' leading.js': 'space',
      'a\\b.js': 'slash',
    });
    await writeTree(path.join(currRoot, 'site/static'), { 'own.js': 'own' });
    const proc = {
      name: 'web',
      outputs: ['site'],
      previousBuildAssets: ['site/static'],
    };
    const kept = await keepPreviousBuildAssets({
      processes: [proc],
      releaseRoot: currRoot,
      releasesRoot,
      previousSha: PREV,
      previousRoots: {},
      builtOutputs: ['site'],
    });
    expect(kept[0]?.files).toBe(2);
    const parsed = await hashOutputWithPreviousBuildAssets({
      root: currRoot,
      output: 'site',
      runtimeStatePaths: [],
      previousBuildAssets: ['site/static'],
    });
    expect(parsed.manifestCount).toBe(1);

    // Nested outputs: ['app/sub', 'app'] selects 'app/sub', so building only 'app' does not wipe 'app/sub/static'.
    const nested = path.join(root, 'nested');
    await writeTree(path.join(nested, 'app/sub/static'), { 'old.js': 'old' });
    await writeManifest(path.join(nested, 'app/sub/static'), PREV, { 'old.js': 'old' });
    await withdrawEarlierPreviousBuildAssets({
      processes: [
        {
          name: 'web',
          outputs: ['app/sub', 'app'],
          previousBuildAssets: ['app/sub/static'],
        },
      ],
      releaseRoot: nested,
      builtOutputs: ['app'],
    });
    expect(
      await readPreviousBuildAssetsManifest(path.join(nested, 'app/sub/static')),
    ).not.toBeNull();

    // Orphaned manifest when directory disappears is unlinked when the enclosing output is built.
    await rm(path.join(nested, 'app/sub/static'), { recursive: true });
    await withdrawEarlierPreviousBuildAssets({
      processes: [
        {
          name: 'web',
          outputs: ['app/sub', 'app'],
          previousBuildAssets: ['app/sub/static'],
        },
      ],
      releaseRoot: nested,
      builtOutputs: ['app/sub'],
    });
    expect(
      await readPreviousBuildAssetsManifest(path.join(nested, 'app/sub/static')),
    ).toBeNull();

    // Normalized runtimeStatePaths and cross-process executable collisions are rejected.
    const fixture = await createReleaseFixture();
    const base = fixture.project.processes.at(0);
    if (!base) throw new Error('fixture process required');
    expect(() =>
      boundReleaseProject({
        ...fixture.project,
        processes: [
          {
            ...base,
            outputs: ['build-output', 'site'],
            previousBuildAssets: ['site/static'],
            runtimeStatePaths: ['site//static'],
          },
        ],
      }),
    ).toThrow('cannot overlap runtime state');
    expect(() =>
      boundReleaseProject({
        ...fixture.project,
        processes: [
          {
            ...base,
            outputs: ['build-output', 'site'],
            previousBuildAssets: ['site/static'],
          },
          {
            ...base,
            name: 'other',
            outputs: ['site'],
            executable: './site/static.previous-build.json',
          },
        ],
      }),
    ).toThrow('process executable cannot be previous build assets');
  });
});
