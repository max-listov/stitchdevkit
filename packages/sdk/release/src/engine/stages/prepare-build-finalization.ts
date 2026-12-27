import path from 'node:path';
import type { OutputEnvironmentFile } from '../../build/environment-file-state.ts';
import {
  assertDeclaredBuildInputs,
  assertDeclaredEnvironmentIsRead,
  describeBuildInputVerdict,
} from '../../build/hermetic-build.ts';
import { barePortEnvironmentName } from '../../contract/port-variable.ts';
import type {
  OutputPreviousBuildAssetDigest,
  PreviousBuildAssetDigestMap,
} from '../../contract/previous-build-assets-contract.ts';
import { readProductReleaseContent } from '../../release/content.ts';
import {
  assertReleaseContentIdentity,
  assertReleaseContentNotes,
  type ReleaseContent,
} from '../../release/content-contract.ts';
import { saveBuildCaches } from '../build-cache.ts';
import {
  assertBuildInputFingerprints,
  resolveBuildInputFingerprints,
} from '../build-inputs.ts';
import { operatorLine } from '../command-output.ts';
import type { ArtifactOperationEvidence } from '../evidence-schema.ts';
import type { ReleaseLayout } from '../layout.ts';
import { createReleaseMetadata, writeReleaseMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { recordOutputEnvironmentFiles } from '../output-environment-files.ts';
import {
  getPreviousBuildAssets,
  hashOutputWithPreviousBuildAssets,
} from '../output-tree-digest.ts';
import { writePreparedIgnoredInventory } from '../prepared-ignored.ts';
import {
  type KeptPreviousBuildAssets,
  keepPreviousBuildAssetsOfRelease,
  withdrawEarlierPreviousBuildAssets,
} from '../previous-build-assets.ts';
import {
  type PublishedEngineProductRelease,
  publishEngineProductRelease,
} from '../product-release.ts';
import type { ReusedOutputBindingMap } from '../reused-output.ts';
import { getRuntimeStatePaths, materializeRuntimeState } from '../runtime-state.ts';
import type { ReleaseGateEvidence } from '../schema-core.ts';
import { measureStageOperation } from '../stage-operations.ts';
import { bindPreparedRelease } from './prepare-binding.ts';
import type { executePreparedBuild } from './prepare-build-execution.ts';
import { builtOutputsOf } from './prepare-candidate.ts';
import type { ReleaseSourcePreparation } from './prepare-types.ts';

/**
 * Computes and verifies `{ builtDigest, servedDigest }` pairs for built outputs that received
 * previous-build assets and merges any pairs carried forward from copied reused outputs.
 *
 * Returns `undefined` when the release carries no `productRelease` or declares no
 * `previousBuildAssets` (and carries no copied pairs). Returns `{}` when a `productRelease`
 * declares `previousBuildAssets` and kept zero files so observation does not fall back to the
 * pre-0.319.0 on-disk compatibility walk.
 */
async function recordPreviousBuildAssetDigests(input: {
  options: ReleaseOptions;
  releaseRoot: string;
  previousSha: string | null;
  builtOutputs: readonly string[];
  kept: readonly KeptPreviousBuildAssets[];
  published: PublishedEngineProductRelease | undefined;
}): Promise<PreviousBuildAssetDigestMap | undefined> {
  const { published } = input;
  if (!published) return undefined;
  const digests = new Map<string, OutputPreviousBuildAssetDigest>(
    Object.entries(published.copiedPreviousBuildAssetDigests),
  );
  const previousBuildAssets = getPreviousBuildAssets(input.options.project);
  const affectedOutputs = [...new Set(input.builtOutputs)]
    .filter((output) => input.kept.some((entry) => entry.assets.startsWith(`${output}/`)))
    .sort();
  if (affectedOutputs.length > 0) {
    const runtimeStatePaths = getRuntimeStatePaths(input.options.project);
    for (const output of affectedOutputs) {
      const expectedBuilt = Object.hasOwn(published.outputTrees, output)
        ? published.outputTrees[output]
        : undefined;
      const computed = await hashOutputWithPreviousBuildAssets({
        root: input.releaseRoot,
        output,
        runtimeStatePaths,
        previousBuildAssets,
        releaseSha: input.options.sha,
        previousSha: input.previousSha,
      });
      if (
        expectedBuilt === undefined ||
        computed.manifestCount === 0 ||
        computed.builtDigest !== expectedBuilt
      ) {
        throw new Error(`previous-build-assets-built-digest-mismatch: ${output}`);
      }
      digests.set(output, {
        builtDigest: computed.builtDigest,
        servedDigest: computed.servedDigest,
      });
    }
  }
  if (digests.size === 0 && previousBuildAssets.length === 0) return undefined;
  return Object.fromEntries(digests);
}

export async function finalizePreparedBuild({
  options,
  layout,
  sources,
  previousSha,
  reusedOutputBindings,
  artifactOperations,
  candidateOutputs,
  execution,
  environmentFile,
}: {
  options: ReleaseOptions;
  layout: ReleaseLayout;
  sources: Exclude<ReleaseSourcePreparation, { mode: 'sources-prewarmed' }>;
  previousSha: string | null;
  reusedOutputBindings: ReusedOutputBindingMap;
  artifactOperations: ArtifactOperationEvidence[];
  candidateOutputs: string[];
  execution: Awaited<ReturnType<typeof executePreparedBuild>>;
  /** The environment file the builds saw, recorded as what the outputs they made were built with. */
  environmentFile: OutputEnvironmentFile;
}): Promise<ReleaseGateEvidence> {
  const { buildMode, bounds, suppliedBuildData, releaseEnvironment } = execution;
  const reusedOutputs = options.plan?.reusedOutputs ?? [];
  /*
   * A build cache accelerates a build. Nothing built here, so there is nothing
   * to save and nothing missing — demanding the cache would be demanding
   * evidence of work this path exists to avoid.
   */
  if (!options.releaseArtifact) {
    const saved = await measureStageOperation('build-cache-save', () =>
      saveBuildCaches(
        options.project,
        layout.releaseRoot,
        layout.stateRoot,
        reusedOutputs,
        sources.buildInputFingerprints,
      ),
    );
    for (const { id, save } of saved) {
      const restored = sources.buildCaches.find((cache) => cache.id === id);
      if (restored) restored.save = save;
    }
  }
  assertBuildInputFingerprints(
    sources.buildInputFingerprints,
    await resolveBuildInputFingerprints(options, { assertPlan: false }),
    'during candidate build',
  );
  /*
   * Fail-closed, and before any of the release's own metadata is written: a
   * hermetic project that produced bytes carrying the place it was built in has
   * not produced a transferable artifact, and the refusal names the input rather
   * than the property. "Let every project watch out for itself" was rejected as
   * an answer — the point of transferable bytes is that nobody has to remember.
   */
  const declaredInputs = await assertDeclaredBuildInputs({
    mode: buildMode,
    bounds: bounds.bounds,
    artifactRoot: layout.releaseRoot,
    binding: releaseEnvironment,
    environmentFile: path.join(layout.releaseRoot, options.project.environmentLink),
    declaredData: options.project.buildData,
    suppliedData: suppliedBuildData,
    outputs: candidateOutputs,
  });
  if (declaredInputs.status === 'refused') {
    throw new Error(`build-input-refused: ${describeBuildInputVerdict(declaredInputs)}`);
  }
  operatorLine(`→ build inputs: ${describeBuildInputVerdict(declaredInputs)}`);
  /*
   * The node fills the name; this asks whether the role can read it. A role
   * that takes its port from a supervision argument instead comes up on the
   * wrong port and looks like a success from every side the node can see.
   */
  const portVariables = [
    ...new Set(
      (options.project.environmentNames?.ports ?? []).map(barePortEnvironmentName),
    ),
  ];
  if (portVariables.length > 0) {
    /*
     * A selective release builds some outputs and binds the rest to the release that serves
     * them; those bytes keep serving, so they are read where they are rather than skipped.
     * Processes whose executable lives outside `outputs` (installed package binaries such as
     * `node_modules/.bin/next` or repository launcher scripts) are scanned alongside outputs.
     */
    const processExecutableRoots = options.project.processes.flatMap((process) => {
      const reusedRoots = new Set<string>();
      for (const output of process.outputs) {
        const binding = reusedOutputBindings[output];
        const processBinding = binding?.processes[process.name];
        if (processBinding) reusedRoots.add(processBinding.releaseRoot);
      }
      const roots =
        reusedRoots.size > 0 &&
        process.outputs.every(
          (output) => reusedOutputBindings[output]?.processes[process.name] !== undefined,
        )
          ? [...reusedRoots]
          : [layout.releaseRoot];
      return roots.map((root) => ({ root, output: process.executable }));
    });
    const read = await assertDeclaredEnvironmentIsRead({
      outputs: [
        ...candidateOutputs.map((output) => ({ root: layout.releaseRoot, output })),
        ...Object.entries(reusedOutputBindings).flatMap(([output, binding]) =>
          [
            ...new Set(Object.values(binding.processes).map((one) => one.releaseRoot)),
          ].map((root) => ({ root, output })),
        ),
        ...processExecutableRoots,
      ],
      names: portVariables,
    });
    if (read.status === 'refused') {
      throw new Error(`${read.reason}: ${read.name} — ${read.detail}`);
    }
  }
  await materializeRuntimeState({
    project: options.project,
    releaseRoot: layout.releaseRoot,
    runtimeStateRoot: layout.runtimeStateRoot,
    outputs: candidateOutputs,
  });
  const metadata = await createReleaseMetadata(
    options,
    layout,
    previousSha,
    sources.gateEvidence,
    sources.buildInputFingerprints,
    /*
     * What this candidate built, as opposed to what it carried over. The two
     * were indistinguishable on disk, which is how a candidate sealed for a
     * component plan came to be reused for a forced-full retry of the same
     * commit with the previous release's bytes standing in for a role the
     * retry required it to build.
     */
    builtOutputsOf(options.plan),
    reusedOutputBindings,
    artifactOperations,
    sources.prepareCache,
  );
  const releaseContentUnit = options.deploymentInstall
    ? options.deploymentInstall.publication.release.unit
    : options.project.productRelease?.unit;
  const releaseContent: ReleaseContent = releaseContentUnit
    ? await readProductReleaseContent({
        repositoryRoot: options.project.repositoryRoot,
        sha: options.sha,
        unit: releaseContentUnit,
      })
    : { status: 'unavailable', reason: 'release-unit-not-declared' };
  assertReleaseContentNotes(
    releaseContent,
    options.deploymentInstall ? { summaryPolicy: 'optional' } : undefined,
  );
  const copiedReusedOutputs = reusedOutputs.filter(
    (output) => reusedOutputBindings[output] === undefined,
  );
  const copiedSet = new Set(copiedReusedOutputs);
  const ownBuiltOutputs = builtOutputsOf(options.plan).filter(
    (output) => !copiedSet.has(output),
  );
  if (!options.deploymentInstall) {
    await withdrawEarlierPreviousBuildAssets({
      processes: options.project.processes,
      releaseRoot: layout.releaseRoot,
      builtOutputs: ownBuiltOutputs,
    });
  }
  const published = await publishEngineProductRelease({
    operations: artifactOperations,
    options,
    fingerprints: sources.buildInputFingerprints,
    outputs: candidateOutputs,
    reused: reusedOutputBindings,
    copiedReusedOutputs,
    previousSha,
  });
  const productRelease = published?.publication;
  if (productRelease)
    assertReleaseContentIdentity(releaseContent, {
      sha: options.sha,
      version: productRelease.release.version,
      unitId: productRelease.release.unit.id,
    });
  /*
   * After the publication, which names the bytes the build made, and before anything hashes the
   * candidate's output trees for this node: the kept files are part of what this release serves.
   */
  const keptPreviousBuildAssets = await keepPreviousBuildAssetsOfRelease({
    options,
    releaseRoot: layout.releaseRoot,
    releasesRoot: layout.releasesRoot,
    previousSha,
    builtOutputs: ownBuiltOutputs,
  });
  const previousBuildAssetDigests = await recordPreviousBuildAssetDigests({
    options,
    releaseRoot: layout.releaseRoot,
    previousSha,
    builtOutputs: ownBuiltOutputs,
    kept: keptPreviousBuildAssets,
    published,
  });
  await writeReleaseMetadata(layout, {
    ...metadata,
    outputEnvironmentFiles: await recordOutputEnvironmentFiles({
      options,
      previousSha,
      built: environmentFile,
    }),
    artifactOperations,
    ...(productRelease ? { productRelease } : {}),
    ...(previousBuildAssetDigests ? { previousBuildAssetDigests } : {}),
    releaseContent,
  });
  await bindPreparedRelease(options, layout);
  /* Last, once nothing of the preparation writes into the root, and before anything runs from it. */
  await writePreparedIgnoredInventory(layout.releaseRoot);
  operatorLine(`✓ prepared ${options.sha}`);
  return sources.gateEvidence;
}
