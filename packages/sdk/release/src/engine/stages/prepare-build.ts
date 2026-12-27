import { operatorLine } from '../command-output.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { buildEnvironmentFileOf } from '../output-environment-files.ts';
import { releaseEnvironmentFor } from '../release-binding.ts';
import type { ReleaseGateEvidence } from '../schema-core.ts';
import { measureStageOperation } from '../stage-operations.ts';
import {
  type PrebuiltCandidate,
  prebuiltEnvironmentDrift,
} from './prebuilt-candidate.ts';
import { bindPreparedRelease } from './prepare-binding.ts';
import { executePreparedBuild } from './prepare-build-execution.ts';
import { finalizePreparedBuild } from './prepare-build-finalization.ts';
import { runBuildPhase } from './prepare-build-phase.ts';
import { builtOutputsOf } from './prepare-candidate.ts';
import type { ReleaseSourcePreparation } from './prepare-types.ts';

/**
 * The build phase as a prewarm left it. Nothing is built or copied again: the commands are
 * resolved and the tree checked as after a build, and the facts the tree does not hold come from
 * the prewarm's record. The serving release is read again and must be the one the prewarm bound
 * its reused outputs to, and the environment file again the one its builds saw, because the
 * release records it as what the outputs were built with; the resume has already compared the
 * build inputs.
 */
async function takePrebuiltCandidate(
  options: ReleaseOptions,
  layout: ReturnType<typeof createReleaseLayout>,
  prebuilt: PrebuiltCandidate,
  releaseEnvironment: Record<string, string>,
): Promise<Awaited<ReturnType<typeof runBuildPhase>>> {
  const previousSha = await getActiveReleaseSha(layout);
  if (previousSha !== prebuilt.previousSha)
    throw new Error(
      `Prebuilt candidate was built against serving release ${prebuilt.previousSha ?? 'none'}; ${previousSha ?? 'none'} serves now. Prepare a fresh candidate`,
    );
  const environmentFile = await buildEnvironmentFileOf(options, layout);
  const drift = prebuiltEnvironmentDrift({
    prebuilt,
    current: {
      releaseEnvironment,
      environmentFile,
      runnerSha256: options.runnerSha256,
    },
    environmentFilePath: layout.environmentFile,
  });
  if (drift !== null)
    throw new Error(`Prebuilt candidate refused: ${drift}. Release again`);
  operatorLine(
    `✓ builds executed in prewarm: ${(prebuilt.durationMs / 1000).toFixed(1)}s, finished ${prebuilt.finishedAt}`,
  );
  return {
    previousSha,
    buildCaches: prebuilt.buildCaches,
    reusedOutputBindings: prebuilt.reusedOutputBindings,
    artifactOperations: [...prebuilt.artifactOperations],
    execution: await measureStageOperation('prebuilt-check', () =>
      executePreparedBuild(
        options,
        layout,
        releaseEnvironment,
        prebuilt.reusedOutputBindings,
        'prebuilt',
      ),
    ),
    environmentFile,
  };
}

export async function buildRelease(
  options: ReleaseOptions,
  sources: ReleaseSourcePreparation,
): Promise<ReleaseGateEvidence> {
  if (sources.mode === 'sources-prewarmed') {
    throw new Error('Prewarmed sources must execute gates before build');
  }
  const layout = createReleaseLayout(options);
  if (sources.mode === 'already-prepared') {
    await measureStageOperation('bind-prepared', () =>
      bindPreparedRelease(options, layout),
    );
    return sources.gateEvidence;
  }
  const releaseEnvironment = releaseEnvironmentFor(options);
  const reusedOutputs = options.plan?.reusedOutputs ?? [];
  const phase = sources.prebuilt
    ? await takePrebuiltCandidate(options, layout, sources.prebuilt, releaseEnvironment)
    : await runBuildPhase({
        options,
        layout,
        releaseEnvironment,
        buildInputFingerprints: sources.buildInputFingerprints,
        gateCreatedReusedOutputs: sources.gateCreatedReusedOutputs,
        releaseInventoryOperation: sources.releaseInventoryOperation,
      });
  const {
    previousSha,
    reusedOutputBindings,
    artifactOperations,
    execution,
    environmentFile,
  } = phase;
  sources.buildCaches.splice(0, sources.buildCaches.length, ...phase.buildCaches);
  const candidateOutputs = [
    ...builtOutputsOf(options.plan),
    ...reusedOutputs.filter((output) => reusedOutputBindings[output] === undefined),
  ].sort();
  return measureStageOperation('build-finalization', () =>
    finalizePreparedBuild({
      options,
      layout,
      sources,
      previousSha,
      reusedOutputBindings,
      artifactOperations,
      candidateOutputs,
      execution,
      environmentFile,
    }),
  );
}
