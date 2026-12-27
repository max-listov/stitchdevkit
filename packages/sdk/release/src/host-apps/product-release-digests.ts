import path from 'node:path';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { isCanonicalRelativePosixPath } from '../contract/paths.ts';
import {
  type OutputPreviousBuildAssetDigest,
  previousBuildAssetsManifestPath,
} from '../contract/previous-build-assets-contract.ts';
import type { ProductionRuntimeManifest } from '../contract/runtime-manifest.ts';
import {
  collectPreviousBuildAssets,
  hashOutputWithPreviousBuildAssets,
  MAX_PREVIOUS_BUILD_ASSETS_MANIFEST_BYTES,
} from '../engine/output-tree-digest.ts';
import { assertDirectoryChain } from '../engine/stages/prepare-tree.ts';
import { assertBindingRoot } from '../process/process-binding-runtime.ts';
import { productOutputForProcess } from '../product/product-release-contract.ts';
import {
  MAX_RELEASE_METADATA_BYTES,
  type RetainedPreviousBuildAssetRecord,
  readRetainedPreviousBuildAssetRecord,
} from '../runtime/generation-read.ts';
import type { HostAppRow } from './contract.ts';
import {
  findProductReleaseTarget,
  type ReconciledProductOutputs,
  reconciledProductOutputKey,
} from './product-release.ts';
import type { HostAppsReadOptions } from './read-options.ts';
import { deploymentKey } from './row-projection.ts';
import {
  anchoredRegularFileFingerprint,
  type BoundedStatFingerprintCache,
} from './stat-fingerprint-cache.ts';

interface MismatchedOutputCandidate {
  readonly scopeKey: string;
  readonly runtimeRoot: string;
  readonly releaseRoot: string;
  readonly releaseSha: string;
  readonly processName: string;
  readonly output: string;
  readonly bindingDigest: string;
}

type RetainedRecordRead =
  | { readonly ok: true; readonly record: RetainedPreviousBuildAssetRecord | null }
  | { readonly ok: false; readonly error: unknown };

function collectMismatchedOutputs(
  rows: readonly HostAppRow[],
  manifests: readonly ProductionRuntimeManifest[],
  runtimeRoots: ReadonlyMap<string, string>,
): MismatchedOutputCandidate[] {
  const candidates = new Map<string, MismatchedOutputCandidate>();
  for (const row of rows) {
    const target = findProductReleaseTarget(row, manifests);
    if (target?.kind !== 'process' || target.processName === undefined) continue;
    if (target.outputs.length === 0) continue;
    const { processName } = target;
    const alreadyMatched = target.publication.artifacts.some((artifact) =>
      target.outputs.every(([output, bindingDigest]) => {
        const evidence = productOutputForProcess(artifact.outputs, output, processName);
        return (
          evidence !== undefined &&
          evidence.sha === target.binding.releaseSha &&
          evidence.digest === bindingDigest
        );
      }),
    );
    if (alreadyMatched) continue;
    const runtimeRoot = runtimeRoots.get(deploymentKey(row.identity));
    if (runtimeRoot === undefined) continue;
    const scopeKey = reconciledProductOutputKey(row.identity, target.binding.releaseRoot);
    for (const [output, bindingDigest] of target.outputs) {
      const hasDigestMismatch = target.publication.artifacts.some((artifact) => {
        const evidence = productOutputForProcess(artifact.outputs, output, processName);
        return (
          evidence !== undefined &&
          evidence.sha === target.binding.releaseSha &&
          evidence.digest !== bindingDigest
        );
      });
      if (!hasDigestMismatch) continue;
      const dedupeKey = `${scopeKey}\0${target.binding.releaseSha}\0${output}\0${bindingDigest}`;
      if (!candidates.has(dedupeKey)) {
        candidates.set(dedupeKey, {
          scopeKey,
          runtimeRoot,
          releaseRoot: target.binding.releaseRoot,
          releaseSha: target.binding.releaseSha,
          processName,
          output,
          bindingDigest,
        });
      }
    }
  }
  return [...candidates.values()];
}

async function listPresentRegularManifestAssets(
  releaseRoot: string,
  relevantAssets: readonly string[],
  signal: AbortSignal | undefined,
): Promise<string[] | null> {
  const present: string[] = [];
  for (const assets of relevantAssets) {
    signal?.throwIfAborted();
    const assetsDir = path.join(releaseRoot, assets);
    await assertDirectoryChain(releaseRoot, assetsDir);
    const manifestStat = await lstatOrNull(previousBuildAssetsManifestPath(assetsDir));
    if (manifestStat === null) continue;
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) return null;
    present.push(assets);
  }
  return present;
}

async function computeLegacyFingerprint(
  releaseRoot: string,
  presentAssets: readonly string[],
): Promise<string | null> {
  const [metaPart, ...manifestParts] = await Promise.all([
    anchoredRegularFileFingerprint(releaseRoot, '.release.json', {
      singleLink: true,
      maxBytes: MAX_RELEASE_METADATA_BYTES,
    }),
    ...presentAssets.map((assets) =>
      anchoredRegularFileFingerprint(
        releaseRoot,
        previousBuildAssetsManifestPath(assets),
        { singleLink: true, maxBytes: MAX_PREVIOUS_BUILD_ASSETS_MANIFEST_BYTES },
      ),
    ),
  ]);
  if (metaPart === null || metaPart === undefined) return null;
  const lines = [metaPart];
  for (let index = 0; index < presentAssets.length; index += 1) {
    const assets = presentAssets[index];
    const part = manifestParts[index];
    if (assets === undefined || part === null || part === undefined) return null;
    lines.push(`${assets}\t${part}`);
  }
  return lines.join('\n');
}

/**
 * Compatibility fallback for retained `0.317.0`–`0.318.1` releases written before
 * `previousBuildAssetDigests` existed (scheduled for removal in the first release after
 * 2027-02-01).
 */
async function resolveLegacyOutputDigest(input: {
  candidate: MismatchedOutputCandidate;
  retained: RetainedPreviousBuildAssetRecord;
  cache: BoundedStatFingerprintCache<OutputPreviousBuildAssetDigest> | undefined;
  signal: AbortSignal | undefined;
}): Promise<OutputPreviousBuildAssetDigest | null> {
  if (!input.retained.runtimeGenerations) return null;
  const processes = Object.values(input.retained.runtimeGenerations).map(
    (entry) => entry.process,
  );
  const previousBuildAssets = collectPreviousBuildAssets(processes);
  if (!previousBuildAssets.every(isCanonicalRelativePosixPath)) return null;
  const relevantAssets = previousBuildAssets.filter((assets) =>
    assets.startsWith(`${input.candidate.output}/`),
  );
  if (relevantAssets.length === 0) return null;
  const presentAssets = await listPresentRegularManifestAssets(
    input.candidate.releaseRoot,
    relevantAssets,
    input.signal,
  );
  if (presentAssets === null || presentAssets.length === 0) return null;
  const cacheKey = `${input.candidate.releaseRoot}\0${input.candidate.output}\0${input.candidate.bindingDigest}`;
  let fingerprint: string | null = null;
  if (input.cache) {
    fingerprint = await computeLegacyFingerprint(
      input.candidate.releaseRoot,
      presentAssets,
    );
    input.signal?.throwIfAborted();
    const cached = input.cache.get(cacheKey, fingerprint);
    if (cached.hit && cached.value.servedDigest === input.candidate.bindingDigest) {
      return cached.value;
    }
  }
  const runtimeStatePaths = [
    ...new Set(processes.flatMap((entry) => entry.runtimeStatePaths)),
  ].sort();
  const computed = await hashOutputWithPreviousBuildAssets({
    root: input.candidate.releaseRoot,
    output: input.candidate.output,
    runtimeStatePaths,
    previousBuildAssets,
    releaseSha: input.candidate.releaseSha,
    ...(input.retained.previousSha !== undefined
      ? { previousSha: input.retained.previousSha }
      : {}),
    assertContinue: () => input.signal?.throwIfAborted(),
  });
  input.signal?.throwIfAborted();
  if (
    computed.manifestCount === 0 ||
    computed.servedDigest !== input.candidate.bindingDigest
  )
    return null;
  const resolved: OutputPreviousBuildAssetDigest = {
    builtDigest: computed.builtDigest,
    servedDigest: computed.servedDigest,
  };
  if (input.cache && fingerprint !== null) {
    const afterPresent = await listPresentRegularManifestAssets(
      input.candidate.releaseRoot,
      relevantAssets,
      input.signal,
    );
    if (
      afterPresent !== null &&
      afterPresent.length === presentAssets.length &&
      afterPresent.every((assets, index) => assets === presentAssets[index])
    ) {
      const afterFingerprint = await computeLegacyFingerprint(
        input.candidate.releaseRoot,
        afterPresent,
      );
      input.signal?.throwIfAborted();
      if (afterFingerprint === fingerprint) {
        input.cache.set(cacheKey, fingerprint, resolved);
      }
    }
  }
  return resolved;
}

/**
 * Resolves `{ builtDigest, servedDigest }` pairs for running rows whose verified binding digest
 * differs from the active manifest's published `productRelease` output digest.
 *
 * For releases written by DevKit 0.319.0+ declaring `previousBuildAssets`, reconciliation reads
 * `previousBuildAssetDigests` from the retained `.release.json` without hashing output trees on
 * every snapshot (sharing the trust boundary of `processActivation.bindings`; post-activation disk
 * mutations are caught by `verifyRelease` and `outputsWrittenAfterActivation`). When that field is
 * absent on a retained `0.317.0`–`0.318.1` release, it hashes the output tree through
 * `hashOutputWithPreviousBuildAssets` and caches only verified cacheable matches in the caller's
 * instance-scoped fingerprint cache after confirming unchanged post-read fingerprints.
 *
 * Any per-row read, boundary, or integrity error leaves only that output unreconciled so
 * `withHostAppProductRelease` marks the affected row(s) `degraded` without failing the snapshot.
 */
export async function resolveProductReleaseOutputDigests(input: {
  rows: readonly HostAppRow[];
  manifests: readonly ProductionRuntimeManifest[];
  runtimeRoots: ReadonlyMap<string, string>;
  cache?: BoundedStatFingerprintCache<OutputPreviousBuildAssetDigest>;
  options?: HostAppsReadOptions;
}): Promise<ReconciledProductOutputs> {
  const reconciled = new Map<string, Map<string, OutputPreviousBuildAssetDigest>>();
  const signal = input.options?.signal;
  signal?.throwIfAborted();
  const candidates = collectMismatchedOutputs(
    input.rows,
    input.manifests,
    input.runtimeRoots,
  );
  if (candidates.length === 0) return new Map();
  const directDirCache = new Map<string, Promise<boolean>>();
  const isDirectDirectory = (directory: string): Promise<boolean> => {
    const cached = directDirCache.get(directory);
    if (cached) return cached;
    const pending = lstatOrNull(directory).then((entry) =>
      Boolean(entry?.isDirectory() && !entry.isSymbolicLink()),
    );
    directDirCache.set(directory, pending);
    return pending;
  };
  const retainedReads = new Map<string, Promise<RetainedRecordRead>>();
  const readRetained = (releaseRoot: string): Promise<RetainedRecordRead> => {
    const existing = retainedReads.get(releaseRoot);
    if (existing) return existing;
    const pending = readRetainedPreviousBuildAssetRecord(
      releaseRoot,
      signal ? { signal } : undefined,
    ).then(
      (record): RetainedRecordRead => ({ ok: true, record }),
      (error: unknown): RetainedRecordRead => ({ ok: false, error }),
    );
    retainedReads.set(releaseRoot, pending);
    return pending;
  };
  for (const candidate of candidates) {
    signal?.throwIfAborted();
    try {
      const releasesRoot = path.join(candidate.runtimeRoot, 'releases');
      assertBindingRoot(
        releasesRoot,
        { kind: 'Process', name: candidate.processName },
        { sha: candidate.releaseSha, releaseRoot: candidate.releaseRoot },
      );
      if (candidate.releaseRoot !== path.join(releasesRoot, candidate.releaseSha)) {
        continue;
      }
      if (
        !(await isDirectDirectory(releasesRoot)) ||
        !(await isDirectDirectory(candidate.releaseRoot))
      ) {
        continue;
      }
      const read = await readRetained(candidate.releaseRoot);
      signal?.throwIfAborted();
      if (!read.ok) throw read.error;
      const retained = read.record;
      if (retained === null || retained.sha !== candidate.releaseSha) continue;
      let resolved: OutputPreviousBuildAssetDigest | null = null;
      if (retained.previousBuildAssetDigests !== undefined) {
        const recorded = Object.hasOwn(
          retained.previousBuildAssetDigests,
          candidate.output,
        )
          ? retained.previousBuildAssetDigests[candidate.output]
          : undefined;
        if (recorded !== undefined && recorded.servedDigest === candidate.bindingDigest) {
          resolved = recorded;
        }
      } else {
        resolved = await resolveLegacyOutputDigest({
          candidate,
          retained,
          cache: input.cache,
          signal,
        });
      }
      if (resolved === null) continue;
      const entry =
        reconciled.get(candidate.scopeKey) ??
        new Map<string, OutputPreviousBuildAssetDigest>();
      entry.set(candidate.output, resolved);
      reconciled.set(candidate.scopeKey, entry);
    } catch {
      // tolerates: corrupt, symlinked, escaped, or mismatched previous-build-asset evidence leaves only this output unreconciled so the affected row stays degraded.
      signal?.throwIfAborted();
    }
  }
  signal?.throwIfAborted();
  return new Map(
    [...reconciled.entries()].map(([scopeKey, outputs]) => [
      scopeKey,
      Object.fromEntries(outputs),
    ]),
  );
}
