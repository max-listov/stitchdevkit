import type { OutputEnvironmentFile } from '../../build/environment-file-state.ts';
import { restoreBuildCaches } from '../build-cache.ts';
import type { ArtifactOperationEvidence } from '../evidence-schema.ts';
import { getActiveReleaseSha, type ReleaseLayout } from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import {
  assertBuildEnvironmentFileUnchanged,
  buildEnvironmentFileOf,
} from '../output-environment-files.ts';
import type { ReleaseInventoryOperation } from '../release-fit.ts';
import type { ReusedOutputBindingMap } from '../reused-output.ts';
import {
  resolveStableBuildPlan,
  transferWorkspaceOutputs,
  withStableBuildWorkspace,
} from '../stable-build-workspace.ts';
import { measureStageOperation } from '../stage-operations.ts';
import { executePreparedBuild } from './prepare-build-execution.ts';
import { reusePreparedOutputs } from './prepare-output-reuse.ts';
import type { GateCreatedOutputEvidence } from './prepare-types.ts';

/**
 * The part of a candidate's build that writes its outputs: build caches restored, outputs the
 * plan reuses bound or copied from the serving release, the build commands run. It writes no
 * metadata and seals nothing, so it is the same work whether a prepare does it after the gates or
 * a prewarm does it while the source gates still run elsewhere.
 */
export async function runBuildPhase(input: {
  options: ReleaseOptions;
  layout: ReleaseLayout;
  releaseEnvironment: Record<string, string>;
  buildInputFingerprints: Record<string, string>;
  gateCreatedReusedOutputs: GateCreatedOutputEvidence[];
  releaseInventoryOperation: ReleaseInventoryOperation | null;
}): Promise<{
  previousSha: string | null;
  buildCaches: Awaited<ReturnType<typeof restoreBuildCaches>>;
  reusedOutputBindings: ReusedOutputBindingMap;
  artifactOperations: ArtifactOperationEvidence[];
  execution: Awaited<ReturnType<typeof executePreparedBuild>>;
  /** The environment file the builds saw, read before they ran and again after them. */
  environmentFile: OutputEnvironmentFile;
}> {
  const { options, layout } = input;
  const previousSha = await getActiveReleaseSha(layout);
  const environmentFile = await buildEnvironmentFileOf(options, layout);
  const reusedOutputs = options.plan?.reusedOutputs ?? [];
  const artifactOperations: ArtifactOperationEvidence[] = input.releaseInventoryOperation
    ? [input.releaseInventoryOperation]
    : [];
  const reusedOutputBindings = await measureStageOperation('output-reuse', () =>
    reusePreparedOutputs({
      options,
      layout,
      sources: { gateCreatedReusedOutputs: input.gateCreatedReusedOutputs },
      previousSha,
      artifactOperations,
    }),
  );
  const stableBuild = resolveStableBuildPlan(options, layout);
  const runInRoot = async (buildRoot: string) => {
    const buildCaches = options.releaseArtifact
      ? []
      : await measureStageOperation('build-cache-restore', () =>
          restoreBuildCaches(
            options.project,
            buildRoot,
            layout.stateRoot,
            reusedOutputs,
            input.buildInputFingerprints,
          ),
        );
    const execution = await measureStageOperation('build-execution', () =>
      executePreparedBuild(
        options,
        layout,
        input.releaseEnvironment,
        reusedOutputBindings,
        'run',
        stableBuild
          ? {
              buildRoot,
              transferOutputs: () =>
                measureStageOperation('build-workspace-transfer', () =>
                  transferWorkspaceOutputs({
                    workspaceRoot: buildRoot,
                    releaseRoot: layout.releaseRoot,
                    plan: stableBuild,
                  }),
                ),
            }
          : undefined,
      ),
    );
    return { buildCaches, execution };
  };
  const { buildCaches, execution } = stableBuild
    ? await withStableBuildWorkspace({ options, layout, plan: stableBuild }, runInRoot)
    : await runInRoot(layout.releaseRoot);
  await assertBuildEnvironmentFileUnchanged(options, layout, environmentFile);
  return {
    previousSha,
    buildCaches,
    reusedOutputBindings,
    artifactOperations,
    execution,
    environmentFile,
  };
}
