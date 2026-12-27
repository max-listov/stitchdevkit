import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { buildDataFingerprintId } from '../build/build-data.ts';
import { resolveBuildMode } from '../build/build-mode.ts';
import { assertCommandResourceIdentity } from '../build/build-resource-identity.ts';
import type {
  OutputPreviousBuildAssetDigest,
  PreviousBuildAssetDigestMap,
} from '../contract/previous-build-assets-contract.ts';
import {
  assertInstallPublicationUnitCompatible,
  type ProductArtifact,
  type ProductPublication,
  type ProductRelease,
  productPublicationTargetDigest,
} from '../product/product-release-contract.ts';
import {
  assertProductReleaseTag,
  inspectProductRelease,
} from '../product/product-release-preflight.ts';
import {
  assertSameProductRelease,
  publishProductRelease,
  readProductReleaseRegistry,
  sealProductReleaseTarget,
} from '../product/product-release-registry.ts';
import { readProductReleaseContent } from '../release/content.ts';
import {
  assertReleaseContentIdentity,
  assertReleaseContentNotes,
} from '../release/content-contract.ts';
import { resolveBuildInputFingerprints } from './build-inputs.ts';
import { hashOutputTrees } from './candidate.ts';
import type { ArtifactOperationEvidence, ReleaseMetadata } from './evidence-schema.ts';
import { createReleaseLayout } from './layout.ts';
import { readReleaseMetadata } from './metadata.ts';
import type { ReleaseOptions } from './options-schema.ts';
import {
  getPreviousBuildAssets,
  hashOutputWithPreviousBuildAssets,
} from './output-tree-digest.ts';
import { assertPreparedPlanDigest } from './previous-verification.ts';
import type { ReusedOutputBindingMap } from './reused-output.ts';
import { getRuntimeStatePaths } from './runtime-state.ts';
import { adoptedArtifactGateEvidence } from './stages/prepare-transport-evidence.ts';

export async function preflightEngineProductRelease(
  options: ReleaseOptions,
  fingerprints?: Record<string, string>,
): Promise<ProductRelease | undefined> {
  const declaration = options.project.productRelease;
  if (!declaration) return undefined;
  if (declaration.unit.kind === 'application' && !options.project.runtimeManifest)
    throw new Error('product-application-requires-runtime-manifest');
  if (options.snapshotBase !== null)
    throw new Error('product-release-requires-committed-source');
  /*
   * Installing a historical publication allows `versionStrategy.timeZone` to differ from the
   * current declaration (for example a regional zone -> UTC) while keeping every other unit field
   * identical. Re-verify the commit, shipping trees and build inputs against the published unit
   * so `shippingDigest` and `assertSameProductRelease` still prove every published byte fail-closed.
   */
  const effectiveUnit = options.deploymentInstall
    ? (() => {
        const publishedUnit = options.deploymentInstall.publication.release.unit;
        assertInstallPublicationUnitCompatible(publishedUnit, declaration.unit);
        return publishedUnit;
      })()
    : declaration.unit;
  const result = await inspectProductRelease({
    repositoryRoot: options.project.repositoryRoot,
    sha: options.sha,
    unit: effectiveUnit,
    registryFile: declaration.registryFile,
    buildInputIds: productBuildInputIds(options),
    buildInputFingerprints:
      fingerprints ??
      (await resolveBuildInputFingerprints(options, { allowPendingContent: true })),
  });
  if ('reason' in result) throw new Error(result.reason);
  if (result.status === 'unchanged')
    throw new Error(
      `product-release-unchanged: deploy published source ${result.release.identity.sha}, not documentation-only source ${options.sha}`,
    );
  await assertProductReleaseTag(options.project.repositoryRoot, result.release);
  if (options.deploymentInstall) {
    if (result.status !== 'retry')
      throw new Error('deployment-install-publication-missing');
    assertSameProductRelease(
      options.deploymentInstall.publication.release,
      result.release,
    );
  }
  const releaseContent = await readProductReleaseContent({
    repositoryRoot: options.project.repositoryRoot,
    sha: options.sha,
    unit: effectiveUnit,
  });
  assertReleaseContentIdentity(releaseContent, {
    sha: options.sha,
    version: result.release.version,
    unitId: effectiveUnit.id,
  });
  assertReleaseContentNotes(
    releaseContent,
    options.deploymentInstall ? { summaryPolicy: 'optional' } : undefined,
  );
  return result.release;
}

/** Expected input scope comes from declarations, never from measured fingerprint keys. */
export function productBuildInputIds(options: ReleaseOptions): string[] {
  const declared = options.project.buildInputs.map((provider) => provider.id);
  const selected = options.plan?.buildInputProviderIds ?? declared;
  if (selected.some((id) => !declared.includes(id)))
    throw new Error('product-build-input-provider-not-declared');
  const data =
    resolveBuildMode(options.project) === 'portable-artifact'
      ? options.project.buildData.map((item) => buildDataFingerprintId(item.id))
      : [];
  const ids = [...selected, ...data];
  if (new Set(ids).size !== ids.length) throw new Error('duplicate-product-build-input');
  return ids.sort();
}

export async function assertPublishedOutputTrees(input: {
  root: string;
  project: ReleaseOptions['project'];
  sha: string;
  artifact: ProductArtifact;
}): Promise<void> {
  const trees = await hashOutputTrees(input.root, Object.keys(input.artifact.outputs), {
    project: input.project,
  });
  const actual = Object.fromEntries(
    Object.entries(trees).map(([output, digest]) => [output, { sha: input.sha, digest }]),
  );
  if (canonicalJson(actual) !== canonicalJson(input.artifact.outputs))
    throw new Error('deployment-install-artifact-does-not-match-published-outputs');
}

/** Only a candidate from these approved outputs may skip adoption on retry. */
export async function assertPreparedInstallation(
  options: ReleaseOptions,
  metadata: ReleaseMetadata,
): Promise<void> {
  const install = options.deploymentInstall;
  const target = options.project.productRelease?.target;
  if (!install || !target) return;
  const artifact = install.publication.artifacts.find((entry) => entry.target === target);
  if (
    !artifact ||
    metadata.sha !== options.sha ||
    !metadata.productRelease ||
    productPublicationTargetDigest(metadata.productRelease, target) !==
      productPublicationTargetDigest(install.publication, target) ||
    !options.releaseArtifact ||
    canonicalJson(metadata.gateEvidence) !==
      canonicalJson(await adoptedArtifactGateEvidence(options.releaseArtifact, options))
  )
    throw new Error('deployment-install-prepared-candidate-conflict');
  if (options.plan) assertPreparedPlanDigest(metadata, canonicalDigest(options.plan));
  assertCommandResourceIdentity(options.project, metadata);
  await assertPublishedOutputTrees({
    root: createReleaseLayout(options).releaseRoot,
    project: options.project,
    sha: options.sha,
    artifact,
  });
}

/**
 * Reconciles a copied reused output whose on-disk bytes include previous-build assets carried
 * from `previousSha`, anchoring `servedDigest` to `previousMetadata` so a forged manifest inside
 * the release root cannot satisfy `productRelease` without matching what `previousSha` served.
 *
 * When `previousMetadata.previousBuildAssetDigests` is absent (compatibility window for retained
 * `0.317.0`–`0.318.1` releases, scheduled for removal in the first release after 2027-02-01),
 * `servedDigest` must match an activated process binding with `sha === previousSha` rooted
 * directly at `<releasesRoot>/<previousSha>`.
 */
async function reconcileCopiedReusedOutput(input: {
  output: string;
  observedDigest: string;
  identity: { sha: string; digest: string };
  releaseRoot: string;
  releasesRoot: string;
  previousSha: string;
  previousMetadata: ReleaseMetadata;
  previousBuildAssets: readonly string[];
  runtimeStatePaths: readonly string[];
}): Promise<OutputPreviousBuildAssetDigest> {
  const { output } = input;
  if (
    input.previousMetadata.sha !== input.previousSha ||
    !input.previousBuildAssets.some((assets) => assets.startsWith(`${output}/`))
  ) {
    throw new Error(`product-reused-output-evidence-mismatch: ${output}`);
  }
  let computed: OutputPreviousBuildAssetDigest & { manifestCount: number };
  try {
    computed = await hashOutputWithPreviousBuildAssets({
      root: input.releaseRoot,
      output,
      runtimeStatePaths: input.runtimeStatePaths,
      previousBuildAssets: input.previousBuildAssets,
      releaseSha: input.identity.sha,
      ...(input.identity.sha === input.previousSha
        ? { previousSha: input.previousMetadata.previousSha }
        : {}),
    });
  } catch (cause) {
    throw new Error(`product-reused-output-evidence-mismatch: ${output}`, { cause });
  }
  if (
    computed.manifestCount === 0 ||
    computed.builtDigest !== input.identity.digest ||
    computed.servedDigest !== input.observedDigest
  ) {
    throw new Error(`product-reused-output-evidence-mismatch: ${output}`);
  }
  const recordedMap = input.previousMetadata.previousBuildAssetDigests;
  if (recordedMap !== undefined) {
    const recorded = Object.hasOwn(recordedMap, output) ? recordedMap[output] : undefined;
    if (
      recorded?.servedDigest !== computed.servedDigest ||
      recorded.builtDigest !== input.identity.digest
    ) {
      throw new Error(`product-reused-output-evidence-mismatch: ${output}`);
    }
  } else {
    const expectedRoot = path.join(input.releasesRoot, input.previousSha);
    const anchored = Object.values(
      input.previousMetadata.processActivation?.bindings ?? {},
    ).some(
      (binding) =>
        binding.sha === input.previousSha &&
        binding.releaseRoot === expectedRoot &&
        Object.hasOwn(binding.outputs, output) &&
        binding.outputs[output] === computed.servedDigest,
    );
    if (!anchored) {
      throw new Error(`product-reused-output-evidence-mismatch: ${output}`);
    }
  }
  return { builtDigest: computed.builtDigest, servedDigest: computed.servedDigest };
}

export interface PublishedEngineProductRelease {
  readonly publication: ProductPublication;
  readonly outputTrees: Record<string, string>;
  readonly copiedPreviousBuildAssetDigests: PreviousBuildAssetDigestMap;
}

export async function publishEngineProductRelease(input: {
  options: ReleaseOptions;
  fingerprints: Record<string, string>;
  outputs: string[];
  reused: ReusedOutputBindingMap;
  copiedReusedOutputs: string[];
  previousSha: string | null;
  operations?: ArtifactOperationEvidence[];
}): Promise<PublishedEngineProductRelease | undefined> {
  const declaration = input.options.project.productRelease;
  if (!declaration) return undefined;
  const measure = async <T>(
    id: ArtifactOperationEvidence['id'],
    action: () => Promise<T>,
  ): Promise<T> => {
    const started = performance.now();
    try {
      return await action();
    } finally {
      input.operations?.push({
        id,
        durationMs: Math.round(performance.now() - started),
        bytes: null,
        source: 'measured',
      });
    }
  };
  const release = await measure('product-preflight', () =>
    preflightEngineProductRelease(input.options, input.fingerprints),
  );
  if (!release) throw new Error('product-release-declaration-missing');
  const layout = createReleaseLayout(input.options);
  const trees = await measure('product-output-hashing', () =>
    hashOutputTrees(layout.releaseRoot, input.outputs, {
      project: input.options.project,
    }),
  );
  const outputs: ProductArtifact['outputs'] = Object.fromEntries(
    Object.entries(trees).map(([output, digest]) => [
      output,
      { sha: input.options.sha, digest },
    ]),
  );
  const copiedDigestEntries = new Map<string, OutputPreviousBuildAssetDigest>();
  if (input.copiedReusedOutputs.length > 0) {
    if (!input.previousSha) throw new Error('product-reuse-requires-previous-release');
    const previous = await retainedProductRelease({
      ...input.options,
      sha: input.previousSha,
    });
    const prior = previous?.artifacts.find(
      (artifact) => artifact.target === declaration.target,
    );
    let previousMetadata: ReleaseMetadata | undefined;
    const previousBuildAssets = getPreviousBuildAssets(input.options.project);
    const runtimeStatePaths = getRuntimeStatePaths(input.options.project);
    for (const output of input.copiedReusedOutputs) {
      const identity =
        prior && Object.hasOwn(prior.outputs, output) ? prior.outputs[output] : undefined;
      const observedDigest = Object.hasOwn(trees, output) ? trees[output] : undefined;
      if (!identity || 'processes' in identity || observedDigest === undefined)
        throw new Error(`product-reused-output-evidence-mismatch: ${output}`);
      if (identity.digest !== observedDigest) {
        previousMetadata ??= await readReleaseMetadata(
          createReleaseLayout({ ...input.options, sha: input.previousSha }),
        );
        copiedDigestEntries.set(
          output,
          await reconcileCopiedReusedOutput({
            output,
            observedDigest,
            identity,
            releaseRoot: layout.releaseRoot,
            releasesRoot: layout.releasesRoot,
            previousSha: input.previousSha,
            previousMetadata,
            previousBuildAssets,
            runtimeStatePaths,
          }),
        );
      }
      outputs[output] = identity;
    }
  }
  const copiedPreviousBuildAssetDigests: PreviousBuildAssetDigestMap =
    Object.fromEntries(copiedDigestEntries);
  for (const [output, binding] of Object.entries(input.reused)) {
    const processes = Object.fromEntries(
      Object.entries(binding.processes).map(([name, source]) => [
        name,
        { sha: source.sha, digest: source.digest },
      ]),
    );
    for (const name of input.options.plan?.processes ?? []) {
      if (input.options.plan?.processOutputs[name]?.includes(output) && trees[output])
        processes[name] = { sha: input.options.sha, digest: trees[output] };
    }
    outputs[output] = { processes };
  }
  const artifact: ProductArtifact = {
    target: declaration.target,
    platform: {
      os: process.platform,
      arch: process.arch,
      runtime: `bun@${Bun.version}`,
    },
    outputs,
  };
  const installation = input.options.deploymentInstall;
  if (installation) {
    const publication = installation.publication;
    const expected = publication.artifacts.find(
      (entry) => entry.target === artifact.target,
    );
    if (!expected || canonicalJson(expected) !== canonicalJson(artifact))
      throw new Error('deployment-install-published-outputs-changed');
    return { publication, outputTrees: trees, copiedPreviousBuildAssetDigests };
  }
  const publication = await measure('product-publication', () =>
    publishProductRelease({
      registryFile: declaration.registryFile,
      release,
      artifact,
      provisional: true,
    }),
  );
  return { publication, outputTrees: trees, copiedPreviousBuildAssetDigests };
}

export async function sealEngineProductRelease(options: ReleaseOptions): Promise<void> {
  const declaration = options.project.productRelease;
  if (!declaration || options.deploymentInstall) return;
  const metadata = await readReleaseMetadata(createReleaseLayout(options));
  if (!metadata.productRelease) return;
  await sealProductReleaseTarget({
    registryFile: declaration.registryFile,
    unitId: metadata.productRelease.release.unit.id,
    version: metadata.productRelease.release.version,
    target: declaration.target,
  });
}

export async function retainedProductRelease(
  options: ReleaseOptions,
): Promise<ProductPublication | undefined> {
  if (!options.project.productRelease) return undefined;
  const layout = createReleaseLayout(options);
  const metadata = await readReleaseMetadata(layout);
  const evidence = metadata.productRelease;
  if (evidence && evidence.release.unit.id !== options.project.productRelease.unit.id)
    throw new Error('product-runtime-unit-mismatch');
  if (!evidence || evidence.release.identity.sha !== options.sha)
    throw new Error('product-runtime-evidence-missing-or-wrong-source');
  const registry = await readProductReleaseRegistry(
    options.project.productRelease.registryFile,
  );
  if (registry.status === 'unknown') throw new Error(registry.reason);
  const published = registry.publications.find(
    (entry) =>
      entry.release.unit.id === evidence.release.unit.id &&
      entry.release.version === evidence.release.version,
  );
  if (!published) throw new Error('product-runtime-version-not-published');
  assertSameProductRelease(published.release, evidence.release);
  const target = options.project.productRelease.target;
  const actual = published.artifacts.find((artifact) => artifact.target === target);
  const expected = evidence.artifacts.find((artifact) => artifact.target === target);
  if (!actual || !expected || canonicalJson(actual) !== canonicalJson(expected))
    throw new Error('product-runtime-artifact-conflict');
  return evidence;
}
