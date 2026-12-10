import { describe, expect, test } from 'bun:test';
import { lstat, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { until } from '../../../../test/fixtures/until.ts';
import {
  buildWorkspaceLockFile,
  buildWorkspaceRoot,
  createReleaseLayout,
} from '../src/engine/layout.ts';
import type { ReleaseOptions } from '../src/engine/options-schema.ts';
import { resolveStableBuildPlan } from '../src/engine/stable-build-workspace.ts';
import { prepareRelease } from '../src/engine/stages/prepare.ts';
import { withKernelFileLock } from '../src/system/kernel-file-lock.ts';
import {
  createNextReleaseBench,
  releaseRootFor,
  verifyRelocatedNextServer,
  type WebpackCompilerCount,
} from './fixtures/next-stable-build-fixture.ts';

function sumWebpackCounts(entries: readonly WebpackCompilerCount[]) {
  return {
    built: entries.reduce((sum, entry) => sum + entry.built, 0),
    stillValid: entries.reduce((sum, entry) => sum + entry.stillValid, 0),
  };
}

describe('Next builds at a stable path so its cache survives releases', () => {
  test('webpack build cache survives new release SHAs and lockfile changes, relocated release serves after workspace removal, and clearing cache returns cold counts', async () => {
    const bench = await createNextReleaseBench({
      bundler: 'webpack',
      buildCaches: [
        {
          id: 'web-next',
          candidatePath: '.next/cache',
          statePath: 'build-cache/web-next',
          keyFiles: ['bun.lock'],
          restore: 'nearest',
          transfer: 'link',
        },
      ],
    });

    // Release 1 (cold)
    await bench.resetWebpackCounts();
    const sha1 = await bench.commitApp({ versionTag: 'v1', lockContent: 'lock-1' });
    const opts1 = bench.optionsFor(sha1);
    const prep1 = await prepareRelease(opts1);
    const cold = sumWebpackCounts(await bench.readWebpackCounts());
    expect(prep1.buildCaches[0]?.hit).toBe(false);
    expect(cold.built).toBeGreaterThan(0);
    expect(cold.stillValid).toBe(0);

    // Release 2 (new release SHA + changed lockfile, nearest cache restored into stable build path)
    await bench.resetWebpackCounts();
    const sha2 = await bench.commitApp({ versionTag: 'v2', lockContent: 'lock-2' });
    const opts2 = bench.optionsFor(sha2);
    const prep2 = await prepareRelease(opts2);
    const warm = sumWebpackCounts(await bench.readWebpackCounts());
    expect(prep2.buildCaches[0]?.hit).toBe(false);
    expect(prep2.buildCaches[0]?.restoredFrom).toMatch(/^[0-9a-f]{64}$/);
    expect(warm.stillValid).toBeGreaterThan(0);
    expect(warm.built).toBeLessThan(cold.built);

    // Release 1 still serves v1 even while stable build-workspace holds v2
    const rel1Root = releaseRootFor(opts1);
    const rel1Live = await verifyRelocatedNextServer({
      releaseRoot: rel1Root,
      expectedVersion: 'v1',
      marker: 'sha1-with-v2-in-workspace',
    });
    expect(rel1Live.homeStatus).toBe(200);
    expect(rel1Live.homeHtml).toContain('home-v1');
    expect(rel1Live.homeHtml).not.toContain('home-v2');
    expect(rel1Live.staticAssetStatus).toBe(200);
    expect(rel1Live.appHealth).toEqual({
      ok: true,
      kind: 'app-route',
      version: 'v1',
      cwd: rel1Root,
    });
    expect(rel1Live.pagesHealth).toEqual({
      ok: true,
      kind: 'pages-api',
      version: 'v1',
    });
    expect(rel1Live.publicAsset).toBe('ASSET_v1');

    // Delete the stable build workspace completely, then verify relocated Release 2 cold start + restart
    const workspace = buildWorkspaceRoot(bench.runtimeRoot);
    await rm(workspace, { recursive: true, force: true });
    expect(await lstat(workspace).catch(() => null)).toBeNull();
    const rel2Root = releaseRootFor(opts2);
    for (const marker of ['sha2-cold', 'sha2-restart']) {
      const served = await verifyRelocatedNextServer({
        releaseRoot: rel2Root,
        expectedVersion: 'v2',
        marker,
      });
      expect(served.homeStatus).toBe(200);
      expect(served.homeHtml).toContain('home-v2');
      expect(served.homeHtml).toContain(marker);
      expect(served.staticAssetStatus).toBe(200);
      expect(served.appHealth).toEqual({
        ok: true,
        kind: 'app-route',
        version: 'v2',
        cwd: rel2Root,
      });
      expect(served.pagesHealth).toEqual({
        ok: true,
        kind: 'pages-api',
        version: 'v2',
      });
      expect(served.publicAsset).toBe('ASSET_v2');
    }

    // Negative control 1: corrupting a saved linked build cache triggers rejection and cold counts
    const cacheRoot = path.join(bench.runtimeRoot, 'state/build-cache/web-next');
    for (const entry of await readdir(cacheRoot)) {
      if (!/^[0-9a-f]{64}$/.test(entry)) continue;
      await writeFile(path.join(cacheRoot, entry, 'corrupted-marker'), 'tampered');
    }
    await bench.resetWebpackCounts();
    const sha3 = await bench.commitApp({ versionTag: 'v3', lockContent: 'lock-3' });
    const prep3 = await prepareRelease(bench.optionsFor(sha3));
    const corruptedCold = sumWebpackCounts(await bench.readWebpackCounts());
    expect(prep3.buildCaches[0]?.hit).toBe(false);
    expect(prep3.buildCaches[0]?.restoredFrom).toBeUndefined();
    expect(corruptedCold.built).toBe(cold.built);
    expect(corruptedCold.stillValid).toBe(0);

    // Negative control 2: removing saved build cache also returns cold webpack counts
    await rm(cacheRoot, { recursive: true, force: true });
    await bench.resetWebpackCounts();
    const sha4 = await bench.commitApp({ versionTag: 'v4', lockContent: 'lock-4' });
    await prepareRelease(bench.optionsFor(sha4));
    const resetCold = sumWebpackCounts(await bench.readWebpackCounts());
    expect(resetCold.built).toBe(cold.built);
    expect(resetCold.stillValid).toBe(0);
  });

  test('Turbopack keeps its unmanaged .next/cache in the stable workspace across releases and serves from releases/<sha> after workspace deletion', async () => {
    const bench = await createNextReleaseBench({ bundler: 'turbopack' });

    const sha1 = await bench.commitApp({ versionTag: 'tp1', lockContent: 'tp-lock-1' });
    const opts1 = bench.optionsFor(sha1);
    await prepareRelease(opts1);
    const workspace = buildWorkspaceRoot(bench.runtimeRoot);
    const workspaceCache = path.join(workspace, '.next/cache');
    expect((await lstat(workspaceCache)).isDirectory()).toBe(true);
    const rel1CacheLink = await lstat(path.join(releaseRootFor(opts1), '.next/cache'));
    expect(rel1CacheLink.isSymbolicLink()).toBe(true);

    // Release 2 (new release SHA + changed lockfile): reuses persistent Turbopack cache in stable workspace
    const sha2 = await bench.commitApp({ versionTag: 'tp2', lockContent: 'tp-lock-2' });
    const opts2 = bench.optionsFor(sha2);
    await prepareRelease(opts2);
    const rel2Root = releaseRootFor(opts2);
    const warmSpans = await bench.readTurbopackPersistenceSpans(
      path.join(rel2Root, '.next'),
    );
    expect(warmSpans['turbopack-persistence']).toBeDefined();

    // Remove the stable build workspace completely and verify relocated Turbopack app starts and answers
    await rm(workspace, { recursive: true, force: true });
    expect(await lstat(workspace).catch(() => null)).toBeNull();
    const served = await verifyRelocatedNextServer({
      releaseRoot: rel2Root,
      expectedVersion: 'tp2',
      marker: 'tp2-relocated',
    });
    expect(served.homeStatus).toBe(200);
    expect(served.homeHtml).toContain('home-tp2');
    expect(served.homeHtml).toContain('tp2-relocated');
    expect(served.staticAssetStatus).toBe(200);
    expect(served.appHealth).toEqual({
      ok: true,
      kind: 'app-route',
      version: 'tp2',
      cwd: rel2Root,
    });
    expect(served.pagesHealth).toEqual({
      ok: true,
      kind: 'pages-api',
      version: 'tp2',
    });
    expect(served.publicAsset).toBe('ASSET_tp2');

    // Negative control: after workspace deletion, the next release rebuilds a fresh cold cache
    const sha3 = await bench.commitApp({ versionTag: 'tp3', lockContent: 'tp-lock-3' });
    const opts3 = bench.optionsFor(sha3);
    await prepareRelease(opts3);
    expect((await lstat(workspaceCache)).isDirectory()).toBe(true);
    const coldAgainSpans = await bench.readTurbopackPersistenceSpans(
      path.join(releaseRootFor(opts3), '.next'),
    );
    expect(coldAgainSpans['turbopack-compaction']).toBeUndefined();
    expect(coldAgainSpans['turbopack-persistence']).toBeDefined();
  });

  test('serializes concurrent Next builds under the project workspace lock and refuses tracked file mutation', async () => {
    const bench = await createNextReleaseBench({
      bundler: 'turbopack',
      buildScriptOverride: `${JSON.stringify(process.execPath)} -e "const fs=require('node:fs'); fs.mkdirSync('.next/cache',{recursive:true}); fs.writeFileSync('.next/BUILD_ID', process.cwd());"`,
    });
    const sha1 = await bench.commitApp({ versionTag: 'lock1', lockContent: 'lock-1' });
    const opts1 = bench.optionsFor(sha1);

    const events: string[] = [];
    let releaseHold!: () => void;
    const holdReleased = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let holdAcquired = false;

    const holder = withKernelFileLock(
      buildWorkspaceLockFile(bench.runtimeRoot),
      async () => {
        holdAcquired = true;
        events.push('holder-acquired');
        await holdReleased;
        events.push('holder-releasing');
      },
      undefined,
      10_000,
    );
    await until(() => holdAcquired, 5_000, 'holder acquired workspace lock');

    const buildPromise = prepareRelease(opts1).then((res) => {
      events.push('build-finished');
      return res;
    });
    // sleeps: brief window while lock is held to prove build does not finish ahead of holder release.
    await Bun.sleep(150);
    expect(events).toEqual(['holder-acquired']);
    releaseHold();
    await holder;
    await buildPromise;
    expect(events).toEqual(['holder-acquired', 'holder-releasing', 'build-finished']);

    const builtCwd = await Bun.file(
      path.join(releaseRootFor(opts1), '.next/BUILD_ID'),
    ).text();
    expect(builtCwd).toBe(buildWorkspaceRoot(bench.runtimeRoot));

    // Tracked file mutation inside stable build workspace is still refused
    const dirtyBench = await createNextReleaseBench({
      bundler: 'turbopack',
      buildScriptOverride: `${JSON.stringify(process.execPath)} -e "const fs=require('node:fs'); fs.writeFileSync('public/asset.txt', 'MUTATED'); fs.mkdirSync('.next',{recursive:true});"`,
    });
    const dirtySha = await dirtyBench.commitApp({
      versionTag: 'dirty1',
      lockContent: 'lock-dirty',
    });
    await expect(prepareRelease(dirtyBench.optionsFor(dirtySha))).rejects.toThrow(
      'Release build changed tracked files',
    );

    // Selective release reusing the Next output skips the stable build workspace completely
    const selectiveOptions: ReleaseOptions = {
      ...opts1,
      plan: opts1.plan
        ? {
            ...opts1.plan,
            kind: 'selective',
            outputs: ['dist/api'],
            reusedOutputs: ['.next'],
          }
        : undefined,
    };
    expect(
      resolveStableBuildPlan(selectiveOptions, createReleaseLayout(selectiveOptions)),
    ).toBeNull();
  });
});
