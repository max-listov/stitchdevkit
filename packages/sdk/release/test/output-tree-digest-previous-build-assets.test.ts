import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  type PreviousBuildAssetsManifest,
  previousBuildAssetsManifestPath,
} from '../src/contract/previous-build-assets-contract.ts';
import {
  type ProductionRuntimeManifest,
  ProductionRuntimeManifestSchema,
} from '../src/contract/runtime-manifest.ts';
import { hashOutputTrees } from '../src/engine/candidate.ts';
import {
  hashOutputWithPreviousBuildAssets,
  readPreviousBuildAssetsManifest,
} from '../src/engine/output-tree-digest.ts';
import { HostAppRowSchema } from '../src/host-apps/contract.ts';
import {
  reconciledProductOutputKey,
  withHostAppProductRelease,
} from '../src/host-apps/product-release.ts';
import { resolveProductReleaseOutputDigests } from '../src/host-apps/product-release-digests.ts';
import { computeReleaseIdentity } from '../src/release/identity.ts';
import { readRetainedPreviousBuildAssetRecord } from '../src/runtime/generation-read.ts';
import { boundReleaseProject } from './fixtures/bound-release-project.ts';
import { createReleaseFixture } from './project-fixture.ts';

const tempRoot = temporaryRoots();
const PREV_SHA = 'a'.repeat(40);
const CURR_SHA = 'b'.repeat(40);
const BUILT = '1'.repeat(64);
const SERVED = '2'.repeat(64);
const OTHER = '3'.repeat(64);
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

async function writeFiles(root: string, files: Record<string, string>): Promise<void> {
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
  const manifestFile = previousBuildAssetsManifestPath(assetsDir);
  await writeFile(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifestFile;
}

describe('hashOutputWithPreviousBuildAssets', () => {
  test('matches hashOutputTrees in DFS localeCompare order and excludes verified inherited files', async () => {
    const root = await tempRoot('devkit-output-digest-');
    const output = 'app/.next';
    const assets = 'app/.next/static';
    await writeFiles(path.join(root, output), {
      'server/app.js': 'export const app = 2;',
      'static/chunk-new.js': 'new chunk',
      'static/constructor': 'prototype-safe name',
      'static-extra/info.txt': 'sibling directory',
      'cache/transient.bin': 'ignored runtime state',
    });
    const cleanCopy = path.join(root, 'clean-next');
    await cp(path.join(root, output), cleanCopy, { recursive: true });
    const runtimeStatePaths = ['app/.next/cache'];
    const expectedBuilt = (
      await hashOutputTrees(root, ['clean-next'], {
        runtimeStatePaths: ['clean-next/cache'],
      })
    )['clean-next'];

    const kept = {
      'chunks/chunk-old.js': 'old chunk bytes',
      'css/old.css': 'body{color:red}',
    };
    await writeFiles(path.join(root, assets), kept);
    await writeManifest(path.join(root, assets), PREV_SHA, kept);
    const expectedServed = (await hashOutputTrees(root, [output], { runtimeStatePaths }))[
      output
    ];
    if (expectedBuilt === undefined || expectedServed === undefined) {
      throw new Error('expected output digests');
    }
    expect(expectedServed).not.toBe(expectedBuilt);

    const computed = await hashOutputWithPreviousBuildAssets({
      root,
      output,
      runtimeStatePaths,
      previousBuildAssets: [assets],
      releaseSha: CURR_SHA,
      previousSha: PREV_SHA,
    });
    expect(computed).toEqual({
      builtDigest: expectedBuilt,
      servedDigest: expectedServed,
      manifestCount: 1,
    });
  });

  test('changes builtDigest or refuses on tamper, forge, empty manifest, symlink, duplicate, and lifecycle misuse', async () => {
    const root = await tempRoot('devkit-output-digest-neg-');
    const makeRelease = async (name: string) => {
      const dir = path.join(root, name);
      await writeFiles(path.join(dir, 'site'), {
        'index.js': 'console.log(1);',
        '_assets/own.js': 'own',
        '_assets/old.js': 'old',
      });
      const manifestFile = await writeManifest(path.join(dir, 'site/_assets'), PREV_SHA, {
        'old.js': 'old',
      });
      return { dir, manifestFile };
    };
    const hashSite = (
      dir: string,
      extra: Partial<Parameters<typeof hashOutputWithPreviousBuildAssets>[0]> = {},
    ) =>
      hashOutputWithPreviousBuildAssets({
        root: dir,
        output: 'site',
        runtimeStatePaths: [],
        previousBuildAssets: ['site/_assets'],
        ...extra,
      });
    const base = await makeRelease('base');
    const baseline = await hashSite(base.dir, {
      releaseSha: CURR_SHA,
      previousSha: PREV_SHA,
    });

    // Undeclared file and modified real build file change both digests.
    await writeFile(path.join(base.dir, 'site/index.js'), 'console.log(2);');
    const mutatedReal = await hashSite(base.dir, {
      releaseSha: CURR_SHA,
      previousSha: PREV_SHA,
    });
    expect(mutatedReal.builtDigest).not.toBe(baseline.builtDigest);
    expect(mutatedReal.servedDigest).not.toBe(baseline.servedDigest);

    // Replacing a real build file and forging the manifest shifts builtDigest.
    const replaced = await makeRelease('replaced');
    await writeFile(path.join(replaced.dir, 'site/_assets/own.js'), 'evil');
    await writeManifest(path.join(replaced.dir, 'site/_assets'), PREV_SHA, {
      'old.js': 'old',
      'own.js': 'evil',
    });
    const replacedDigest = await hashSite(replaced.dir);
    expect(replacedDigest.builtDigest).not.toBe(baseline.builtDigest);
    expect(replacedDigest.servedDigest).not.toBe(baseline.servedDigest);

    // Modified kept chunk without updating manifest fails closed.
    const keptMutated = await makeRelease('kept-mutated');
    await writeFile(path.join(keptMutated.dir, 'site/_assets/old.js'), 'tampered');
    await expect(hashSite(keptMutated.dir)).rejects.toThrow(
      'previous-build-assets-file-mismatch',
    );

    // Empty files array is rejected as unreadable.
    const empty = await makeRelease('empty');
    await writeFile(
      empty.manifestFile,
      JSON.stringify({ schema: 'previous-build-assets/v1', from: PREV_SHA, files: [] }),
    );
    await expect(
      readPreviousBuildAssetsManifest(path.join(empty.dir, 'site/_assets')),
    ).rejects.toThrow('previous-build-assets-manifest-unreadable');

    // Symlinked manifest is refused via O_NOFOLLOW.
    const sym = await makeRelease('sym');
    const target = path.join(sym.dir, 'outside.json');
    await writeFile(target, await Bun.file(sym.manifestFile).text());
    await rm(sym.manifestFile);
    await symlink(target, sym.manifestFile);
    await expect(
      readPreviousBuildAssetsManifest(path.join(sym.dir, 'site/_assets')),
    ).rejects.toThrow('previous-build-assets-manifest-unreadable');

    // Symlinked kept file is rejected (must be regular file).
    const symFile = await makeRelease('sym-file');
    await writeFile(path.join(symFile.dir, 'real.js'), 'old');
    await rm(path.join(symFile.dir, 'site/_assets/old.js'));
    await symlink(
      path.join(symFile.dir, 'real.js'),
      path.join(symFile.dir, 'site/_assets/old.js'),
    );
    await expect(hashSite(symFile.dir)).rejects.toThrow(
      'previous-build-assets-file-mismatch',
    );

    // Duplicate entry inside manifest is rejected.
    const dup = await makeRelease('dup');
    const entry = { path: 'old.js', sha256: sha256('old'), bytes: 3 };
    await writeFile(
      dup.manifestFile,
      JSON.stringify({
        schema: 'previous-build-assets/v1',
        from: PREV_SHA,
        files: [entry, entry],
      }),
    );
    await expect(hashSite(dup.dir)).rejects.toThrow(
      'previous-build-assets-duplicate-entry',
    );

    // Missing assets directory with standalone manifest is rejected.
    const missingDir = await makeRelease('missing-dir');
    await rm(path.join(missingDir.dir, 'site/_assets'), { recursive: true });
    await expect(hashSite(missingDir.dir)).rejects.toThrow(
      'previous-build-assets-not-a-directory',
    );

    // Predecessorless release, self-inheritance, non-canonical, and overlapping declarations are rejected.
    const valid = await makeRelease('valid');
    await expect(hashSite(valid.dir, { previousSha: null })).rejects.toThrow(
      'previous-build-assets-unexpected-manifest',
    );
    await expect(hashSite(valid.dir, { releaseSha: PREV_SHA })).rejects.toThrow(
      'previous-build-assets-self-inheritance',
    );
    await expect(
      hashSite(valid.dir, { previousBuildAssets: ['site/_assets/'] }),
    ).rejects.toThrow('previous-build-assets-path-invalid');
    await expect(
      hashSite(valid.dir, {
        previousBuildAssets: ['site/_assets', 'site/_assets/sub'],
      }),
    ).rejects.toThrow('previous-build-assets-overlap');
  });
});

describe('project validation and observation reconciliation boundaries', () => {
  test('rejects non-canonical, overlapping, and manifest-colliding previousBuildAssets declarations', async () => {
    const fixture = await createReleaseFixture();
    const proc = fixture.project.processes.at(0);
    if (!proc) throw new Error('fixture process required');
    const declare = (patch: Partial<typeof proc>) =>
      boundReleaseProject({
        ...fixture.project,
        processes: [{ ...proc, outputs: ['build-output', 'site'], ...patch }],
      });
    expect(() => declare({ previousBuildAssets: ['site/_assets/'] })).toThrow(
      'canonical relative POSIX',
    );
    expect(() =>
      declare({ previousBuildAssets: ['site/_assets', 'site/_assets/chunks'] }),
    ).toThrow('cannot overlap another declaration or its manifest');
    expect(() =>
      declare({
        previousBuildAssets: ['site/_assets'],
        runtimeStatePaths: ['site/_assets.previous-build.json'],
      }),
    ).toThrow('cannot overlap runtime state');
  });

  test('readRetainedPreviousBuildAssetRecord skips unknown runtimeGenerations when digests are present', async () => {
    const root = await tempRoot('devkit-retained-pba-');
    await writeFile(
      path.join(root, '.release.json'),
      JSON.stringify({
        sha: CURR_SHA,
        previousSha: PREV_SHA,
        previousBuildAssetDigests: {
          site: { builtDigest: BUILT, servedDigest: SERVED },
        },
        runtimeGenerations: { web: { schema: 'future-generation/v99', broken: true } },
      }),
    );
    const record = await readRetainedPreviousBuildAssetRecord(root);
    expect(record).toEqual({
      sha: CURR_SHA,
      previousBuildAssetDigests: {
        site: { builtDigest: BUILT, servedDigest: SERVED },
      },
    });
  });

  test('resolveProductReleaseOutputDigests enforces root confinement, SHA parity, deployment scoping, empty map, symlink refusal, and AbortSignal', async () => {
    const root = await tempRoot('devkit-reconcile-bounds-');
    const runtimeA = path.join(root, 'app-a');
    const runtimeB = path.join(root, 'app-b');
    const releaseA = path.join(runtimeA, 'releases', CURR_SHA);
    await mkdir(releaseA, { recursive: true });
    await writeFile(
      path.join(releaseA, '.release.json'),
      JSON.stringify({
        sha: CURR_SHA,
        previousBuildAssetDigests: {
          site: { builtDigest: BUILT, servedDigest: SERVED },
        },
      }),
    );
    const makePair = (projectId: string, releaseRoot: string, servedDigest = SERVED) => {
      const identity: ProductionRuntimeManifest['identity'] = {
        schemaVersion: 1,
        projectId,
        deploymentId: 'primary',
        environment: 'production',
      };
      const manifest = ProductionRuntimeManifestSchema.parse({
        schema: 'runtime-manifest/v1',
        identity,
        releaseSha: CURR_SHA,
        rollbackIdentity: null,
        policy: {
          mode: 'production',
          dev: false,
          watch: false,
          hmr: false,
          build: false,
          typecheck: false,
        },
        targets: [
          {
            kind: 'systemd',
            id: 'web',
            unit: `${projectId}-web.service`,
            lifecycle: 'continuous',
            criticality: 'critical',
            probes: [],
            resourceBudget: { memoryMb: 128, cpuPercent: 50 },
          },
        ],
        productRelease: {
          release: {
            schema: 'product-release/v1',
            unit: {
              id: projectId,
              kind: 'application',
              manifest: 'package.json',
              changelog: 'CHANGELOG.md',
              tagPrefix: 'v',
              shippingPaths: ['src'],
              targets: ['linux-x64'],
              members: [],
              zeroMajorBreaking: 'minor',
            },
            version: '1.0.0',
            tag: 'v1.0.0',
            identity: computeReleaseIdentity({
              sha: CURR_SHA,
              buildInputFingerprints: {},
            }),
            shippingDigest: BUILT,
            notes: 'Publish application output for reconciliation.',
            impact: { kind: 'patch', audience: [], migration: '' },
          },
          artifacts: [
            {
              target: 'linux-x64',
              platform: { os: 'linux', arch: 'x64', runtime: 'bun' },
              outputs: { site: { sha: CURR_SHA, digest: BUILT } },
            },
          ],
          publishedAt: '2026-12-18T00:00:00.000Z',
        },
      });
      const row = HostAppRowSchema.parse({
        identity: { ...identity, targetId: 'web' },
        management: 'release',
        selector: `${projectId}-web`,
        alias: projectId,
        process: 'web',
        state: 'running',
        incident: null,
        releaseSha: CURR_SHA,
        activeReleaseSha: CURR_SHA,
        binding: {
          status: 'verified',
          releaseSha: CURR_SHA,
          releaseRoot,
          outputs: { site: servedDigest },
        },
        unit: null,
        pid: 1,
        uptimeMs: 1,
        restarts: 0,
        cpuUsageNSec: null,
        cpuPercent: null,
        memoryCurrentBytes: null,
        memoryPeakBytes: null,
        memoryHighBytes: null,
        memoryLimitBytes: null,
        tasksCurrent: null,
        contract: 'operator-v1',
      });
      return { manifest, row };
    };

    // app-a is valid; app-b spoofs binding.releaseRoot pointing at app-a's release.
    const a = makePair('app-a', releaseA);
    const bSpoof = makePair('app-b', releaseA);
    const runtimeRoots = new Map([
      ['app-a/primary/production', runtimeA],
      ['app-b/primary/production', runtimeB],
    ]);
    const reconciled = await resolveProductReleaseOutputDigests({
      rows: [a.row, bSpoof.row],
      manifests: [a.manifest, bSpoof.manifest],
      runtimeRoots,
    });
    expect(reconciled.has(reconciledProductOutputKey(a.row.identity, releaseA))).toBe(
      true,
    );
    expect(
      reconciled.has(reconciledProductOutputKey(bSpoof.row.identity, releaseA)),
    ).toBe(false);
    expect(
      withHostAppProductRelease(a.row, [a.manifest], reconciled).productRelease?.version,
    ).toBe('1.0.0');
    expect(
      withHostAppProductRelease(bSpoof.row, [bSpoof.manifest], reconciled).state,
    ).toBe('degraded');

    // Mismatched servedDigest, wrong retained SHA, empty {}, and symlinked .release.json all degrade.
    const resolveA = (row = a.row) =>
      resolveProductReleaseOutputDigests({
        rows: [row],
        manifests: [a.manifest],
        runtimeRoots,
      });
    const aWrongDigest = makePair('app-a', releaseA, OTHER);
    expect(
      withHostAppProductRelease(
        aWrongDigest.row,
        [a.manifest],
        await resolveA(aWrongDigest.row),
      ).state,
    ).toBe('degraded');

    await writeFile(
      path.join(releaseA, '.release.json'),
      JSON.stringify({
        sha: PREV_SHA,
        previousBuildAssetDigests: { site: { builtDigest: BUILT, servedDigest: SERVED } },
      }),
    );
    expect((await resolveA()).size).toBe(0);

    await writeFile(
      path.join(releaseA, '.release.json'),
      JSON.stringify({ sha: CURR_SHA, previousBuildAssetDigests: {} }),
    );
    expect((await resolveA()).size).toBe(0);

    const realMeta = path.join(root, 'outside-release.json');
    await writeFile(
      realMeta,
      JSON.stringify({
        sha: CURR_SHA,
        previousBuildAssetDigests: { site: { builtDigest: BUILT, servedDigest: SERVED } },
      }),
    );
    await rm(path.join(releaseA, '.release.json'));
    await symlink(realMeta, path.join(releaseA, '.release.json'));
    expect((await resolveA()).size).toBe(0);

    // Aborted signal is rethrown, never swallowed.
    const controller = new AbortController();
    controller.abort(new Error('cancelled-by-caller'));
    await expect(
      resolveProductReleaseOutputDigests({
        rows: [a.row],
        manifests: [a.manifest],
        runtimeRoots,
        options: { signal: controller.signal },
      }),
    ).rejects.toThrow('cancelled-by-caller');
  });
});
