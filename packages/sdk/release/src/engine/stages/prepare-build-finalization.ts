import path from 'node:path';
import type { OutputEnvironmentFile } from '../../build/environment-file-state.ts';
import {
  assertDeclaredBuildInputs,
  assertDeclaredEnvironmentIsRead,
  describeBuildInputVerdict,
} from '../../build/hermetic-build.ts';
import { barePortEnvironmentName } from '../../contract/port-variable.ts';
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
import type { ArtifactOperationEvidence } from '../evidence-schema.ts';
import type { ReleaseLayout } from '../layout.ts';
import { createReleaseMetadata, writeReleaseMetadata } from '../metadata.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { recordOutputEnvironmentFiles } from '../output-environment-files.ts';
import { writePreparedIgnoredInventory } from '../prepared-ignored.ts';
import { keepPreviousBuildAssetsOfRelease } from '../previous-build-assets.ts';
import { publishEngineProductRelease } from '../product-release.ts';
import type { ReusedOutputBindingMap } from '../reused-output.ts';
import { materializeRuntimeState } from '../runtime-state.ts';
import type { ReleaseGateEvidence } from '../schema-core.ts';
import { measureStageOperation } from '../stage-operations.ts';
import { bindPreparedRelease } from './prepare-binding.ts';
import type { executePreparedBuild } from './prepare-build-execution.ts';
import { builtOutputsOf } from './prepare-candidate.ts';
import type { ReleaseSourcePreparation } from './prepare-types.ts';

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
  console.log(`→ build inputs: ${describeBuildInputVerdict(declaredInputs)}`);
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
  const productRelease = await publishEngineProductRelease({
    operations: artifactOperations,
    options,
    fingerprints: sources.buildInputFingerprints,
    outputs: candidateOutputs,
    reused: reusedOutputBindings,
    copiedReusedOutputs: reusedOutputs.filter(
      (output) => reusedOutputBindings[output] === undefined,
    ),
    previousSha,
  });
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
  await keepPreviousBuildAssetsOfRelease({
    options,
    releaseRoot: layout.releaseRoot,
    releasesRoot: layout.releasesRoot,
    previousSha,
    builtOutputs: builtOutputsOf(options.plan),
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
    releaseContent,
  });
  await bindPreparedRelease(options, layout);
  /* Last, once nothing of the preparation writes into the root, and before anything runs from it. */
  await writePreparedIgnoredInventory(layout.releaseRoot);
  console.log(`✓ prepared ${options.sha}`);
  return sources.gateEvidence;
}
