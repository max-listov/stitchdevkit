import { writeFile } from 'node:fs/promises';
import type { z } from 'zod';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import { restoreDevkitArchive } from '../../../../src/devkit-restore.ts';
import { resolveBuildMode } from '../../build/build-mode.ts';
import { commandResourceIdentity } from '../../build/build-resource-identity.ts';
import { runDisposableInstall } from '../../build/managed-install.ts';
import {
  partitionReleaseGates,
  partitionReleaseGatesByExecution,
} from '../../contract/commands.ts';
import { resolveReleaseCommand } from '../../contract/environment.ts';
import { clearedRetiredHandoffEnvironment } from '../../deployment/retired-handoff.ts';
import {
  assertBuildInputFingerprints,
  resolveBuildInputFingerprints,
} from '../build-inputs.ts';
import { STAGE_COMMAND_CEILING_MS } from '../command.ts';
import { operatorLine } from '../command-output.ts';
import {
  type ExecutedCommandWitness,
  runCommandWithWitness,
} from '../command-satisfaction.ts';
import { linkReleaseEnvironment, type ReleaseLayout } from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { restorePrepareCache } from '../prepare-cache.ts';
import type { PrepareCacheEvidence } from '../prepare-cache-evidence.ts';
import { savePrepareCache } from '../prepare-cache-save.ts';
import { artifactBytesToWrite, releaseHeldByNode } from '../release-artifact.ts';
import { gateEnvironmentFor, releaseEnvironmentFor } from '../release-binding.ts';
import {
  assertReleaseFits,
  nodeReleaseFloorBytes,
  type ReleaseInventoryOperation,
  ReleaseWouldNotFitError,
} from '../release-fit.ts';
import { addReleaseWorktree, releaseTreeFiles } from '../release-tree.ts';
import {
  buildEnvironmentDigest,
  type PrebuiltCandidate,
  PrebuiltCandidateSchema,
} from './prebuilt-candidate.ts';
import { runBuildPhase } from './prepare-build-phase.ts';
import { pruneStaleReleaseRegistration } from './prepare-candidate.ts';
import { PrewarmMarkerSchema, prewarmMarker } from './prepare-resume.ts';
import type {
  MeasurePreparation,
  PrepareOperation,
  PrepareSourcesInput,
  ReleaseSourcePreparation,
} from './prepare-types.ts';
import { reclaimUnservedCandidates } from './prepare-unserved.ts';
import { removeInterruptedCandidates } from './sync.ts';

export interface InstalledSources {
  releaseEnvironment: Record<string, string>;
  coldPrepare: boolean;
  generated: ExecutedCommandWitness | null;
  prepareCache: PrepareCacheEvidence | null;
  releaseInventoryOperation: ReleaseInventoryOperation | null;
  /** The build the resumed prewarm ran, for the gate step to accept or refuse. */
  prebuilt: PrebuiltCandidate | null;
}

/**
 * Why a prewarm leaves this candidate unbuilt, or null when it may build it. A gate this node
 * runs on the candidate runs before its builds, on a tree that holds no outputs yet; a prewarm
 * that built first would hand that gate a different tree. So the build moves into the prewarm
 * only when the plan leaves the node no artifact gate of its own.
 */
function prebuildRefusal(options: ReleaseOptions): string | null {
  if (!options.plan) return 'the release has no component plan';
  const here = new Set(
    partitionReleaseGatesByExecution(options.project, options.plan).target,
  );
  const gated = partitionReleaseGates(options.project, options.plan).artifact.filter(
    (id) => here.has(id),
  );
  return gated.length > 0
    ? `this node gates the candidate before its builds: ${gated.join(', ')}`
    : null;
}

/**
 * Build the candidate inside the prewarm, while the source gates still run on the operator's
 * machine: the builds do not depend on their verdict and change nothing that serves. The
 * candidate stays unsealed, with no metadata, so nothing activates it and no release of another
 * commit takes it; a prepare of this commit takes the outputs for the same build inputs.
 */
async function prebuildCandidate(input: {
  options: ReleaseOptions;
  layout: ReleaseLayout;
  releaseEnvironment: Record<string, string>;
  releaseInventoryOperation: ReleaseInventoryOperation | null;
}): Promise<PrebuiltCandidate> {
  const startedAt = new Date();
  const buildInputFingerprints = await resolveBuildInputFingerprints(input.options, {
    allowPendingContent: true,
  });
  const phase = await runBuildPhase({
    ...input,
    buildInputFingerprints,
    gateCreatedReusedOutputs: [],
  });
  assertBuildInputFingerprints(
    buildInputFingerprints,
    await resolveBuildInputFingerprints(input.options, { allowPendingContent: true }),
    'during the prewarm build',
  );
  const finishedAt = new Date();
  return PrebuiltCandidateSchema.parse({
    previousSha: phase.previousSha,
    buildEnvironmentDigest: buildEnvironmentDigest({
      releaseEnvironment: input.releaseEnvironment,
      environmentFile: phase.environmentFile,
      runnerSha256: input.options.runnerSha256,
    }),
    environmentFile: phase.environmentFile,
    buildInputFingerprints,
    buildCaches: phase.buildCaches,
    reusedOutputBindings: phase.reusedOutputBindings,
    artifactOperations: phase.artifactOperations,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt.toISOString(),
    durationMs: finishedAt.getTime() - startedAt.getTime(),
  });
}

export async function installReleaseSources({
  options,
  layout,
  input,
  resumedPrewarm,
  operations,
  measure,
}: {
  options: ReleaseOptions;
  layout: ReleaseLayout;
  input: PrepareSourcesInput;
  resumedPrewarm: z.infer<typeof PrewarmMarkerSchema> | null;
  operations: PrepareOperation[];
  measure: MeasurePreparation;
}): Promise<ReleaseSourcePreparation | InstalledSources> {
  if (!resumedPrewarm) {
    await measure('remove-interrupted', () =>
      removeInterruptedCandidates(options, layout),
    );
  }

  let releaseInventoryOperation: ReleaseInventoryOperation | null = null;
  if (!resumedPrewarm) {
    const checkReleaseFit = async () =>
      (
        await assertReleaseFits({
          policy: options.project.retention,
          layout,
          ...(options.nodeStateRoot ? { nodeStateRoot: options.nodeStateRoot } : {}),
          nodeFloorBytes: await nodeReleaseFloorBytes(options),
          projectId: options.project.id,
          ...(options.releaseArtifact
            ? {
                writesBytes: await artifactBytesToWrite({
                  artifactRoot: options.releaseArtifact,
                  heldRoot: await releaseHeldByNode(layout.runtimeRoot, options.sha),
                  runsNothing: options.project.processes.length === 0,
                }),
              }
            : {}),
        })
      ).inventory;
    try {
      releaseInventoryOperation = await measure('release-fit', checkReleaseFit);
    } catch (error) {
      if (!(error instanceof ReleaseWouldNotFitError)) throw error;
      const reclaimed = await measure('reclaim-unserved', () =>
        reclaimUnservedCandidates(options, layout),
      );
      if (reclaimed === 0) throw error;
      releaseInventoryOperation = await measure('release-fit', checkReleaseFit);
    }
    await measure('worktree', async () => {
      await pruneStaleReleaseRegistration(layout);
      await addReleaseWorktree({
        repositoryRoot: layout.repositoryRoot,
        releaseRoot: layout.releaseRoot,
        sha: options.sha,
        sparse: await releaseTreeFiles(options, layout.repositoryRoot),
      });
    });
    /*
     * The opaque environment file is the leak path a hermetic build must not
     * have. Linking it into the candidate before the frozen install and the
     * builds is exactly how a value of place reaches bytes that were supposed
     * to be transferable, so a hermetic project never gets the link and reads
     * declared names instead.
     */
    if (resolveBuildMode(options.project) !== 'portable-artifact') {
      await measure('link-environment', () => linkReleaseEnvironment(layout));
    }
  }
  const releaseEnvironment = releaseEnvironmentFor(options);

  await options.project.runtime.assertCurrent(layout.releaseRoot);
  if (options.releaseArtifact) {
    if (input.gates === 'defer') {
      throw new Error('artifact-delivery-cannot-prewarm-source-build');
    }
    return {
      releaseEnvironment,
      generated: null,
      coldPrepare: false,
      prepareCache: null,
      releaseInventoryOperation,
      prebuilt: null,
    };
  }
  /* The archive is not in git: a candidate has it from this machine's origin before anything installs. */
  await measure('restore-devkit-archive', () =>
    restoreDevkitArchive({ root: layout.releaseRoot }),
  );
  const prepareCache = resumedPrewarm
    ? {
        hit: !resumedPrewarm.coldPrepare,
        key: '',
        evidence: resumedPrewarm.prepareCache,
      }
    : await restorePrepareCache({
        project: options.project,
        releaseRoot: layout.releaseRoot,
        stateRoot: layout.stateRoot,
        runnerSha256: options.runnerSha256,
      });
  let generated: ExecutedCommandWitness | null = null;
  let prepareCacheEvidence = prepareCache.evidence;
  if (!resumedPrewarm && !prepareCache.hit) {
    const coldPreparationStartedAt = Date.now();
    await measure('install', () =>
      runDisposableInstall(
        {
          ...resolveReleaseCommand(layout.releaseRoot, options.project.commands.install),
          env: releaseEnvironment,
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        },
        layout.releaseRoot,
      ),
    );
    const generate = options.project.commands.generate;
    if (generate) {
      const gateEnvironment = await gateEnvironmentFor(options);
      generated = await measure('generate', () =>
        runCommandWithWitness({
          ...resolveReleaseCommand(layout.releaseRoot, generate),
          env: {
            ...clearedRetiredHandoffEnvironment(),
            ...gateEnvironment,
          },
          descendants: 'terminate-after-leader',
          output: 'operator',
          timeoutMs: STAGE_COMMAND_CEILING_MS,
        }),
      );
    }
    const coldPreparationDurationMs = Date.now() - coldPreparationStartedAt;
    prepareCacheEvidence = await measure('prepare-cache-save', () =>
      savePrepareCache({
        project: options.project,
        releaseRoot: layout.releaseRoot,
        stateRoot: layout.stateRoot,
        runnerSha256: options.runnerSha256,
        key: prepareCache.key,
        coldPreparationDurationMs,
        priorEvidence: prepareCache.evidence,
      }),
    );
  }
  if (input.gates === 'defer') {
    let prebuilt: PrebuiltCandidate | undefined;
    if (input.build) {
      const refusal = prebuildRefusal(options);
      if (refusal) operatorLine(`→ prewarm leaves the builds to the release: ${refusal}`);
      else
        prebuilt = await measure('prewarm-build', () =>
          prebuildCandidate({
            options,
            layout,
            releaseEnvironment,
            releaseInventoryOperation,
          }),
        );
    }
    const marker = PrewarmMarkerSchema.parse({
      ...commandResourceIdentity(options.project),
      schemaVersion: 1,
      sha: options.sha,
      coldPrepare: !prepareCache.hit,
      prepareCache: prepareCacheEvidence,
      preparedAt: new Date().toISOString(),
      ...(options.plan ? { preparedPlanDigest: canonicalDigest(options.plan) } : {}),
      ...(prebuilt ? { prebuilt } : {}),
    });
    await writeFile(
      prewarmMarker(layout.releaseRoot),
      `${JSON.stringify(marker, null, 2)}\n`,
    );
    return {
      mode: 'sources-prewarmed',
      gateEvidence: null,
      coldPrepare: !prepareCache.hit,
      prepareCache: prepareCacheEvidence,
      gateCaches: [],
      buildInputFingerprints: await resolveBuildInputFingerprints(options, {
        allowPendingContent: true,
      }),
      buildCaches: [],
      gateCreatedReusedOutputs: [],
      releaseInventoryOperation,
      operations: [...operations],
    };
  }
  return {
    releaseEnvironment,
    generated,
    coldPrepare: !prepareCache.hit,
    prepareCache: prepareCacheEvidence,
    releaseInventoryOperation,
    prebuilt: resumedPrewarm?.prebuilt ?? null,
  };
}
