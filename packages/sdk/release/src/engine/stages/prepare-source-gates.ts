import path from 'node:path';
import { lstatOrNull } from '../../../../src/fs-presence.ts';
import {
  RUN_PROGRESS_DISABLED,
  RUN_PROGRESS_ENVIRONMENT,
} from '../../../../src/run-progress-contract.ts';
import { resolveBuildMode } from '../../build/build-mode.ts';
import { resolveReleaseGateBatches } from '../../contract/commands.ts';
import { resolveReleaseObservationIdentity } from '../../contract/observation.ts';
import {
  probeRetiredDeploymentHandoff,
  withMaterializedRetiredHandoff,
} from '../../deployment/retired-handoff.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../../host-apps/profile-location.ts';
import { runReleaseGateBatches } from '../../plan/gate-execution.ts';
import { resolveBuildInputFingerprints } from '../build-inputs.ts';
import { operatorLine } from '../command-output.ts';
import { restoreGateCaches, saveGateCaches } from '../gate-cache.ts';
import {
  getActiveReleaseSha,
  type ReleaseLayout,
  withoutReleaseEnvironment,
} from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import { gateEnvironmentFor } from '../release-binding.ts';
import { resolveReleaseProgressIsolation } from '../run/run-progress-isolation.ts';
import { PrebuiltCandidateUnusable } from './prebuilt-candidate.ts';
import type { InstalledSources } from './prepare-install.ts';
import {
  acceptTransportGateEvidence,
  adoptedArtifactGateEvidence,
  evidenceCoversActivatedBytes,
} from './prepare-transport-evidence.ts';
import { captureGateCreatedOutput } from './prepare-tree.ts';
import type {
  GateCreatedOutputEvidence,
  MeasurePreparation,
  PrepareOperation,
  ReleaseSourcePreparation,
} from './prepare-types.ts';

async function probeLocalStageRetiredHandoff(
  options: ReleaseOptions,
  layout: ReleaseLayout,
) {
  if (!options.nodeStateRoot) return null;
  const identity = resolveReleaseObservationIdentity(options.project);
  if (!identity) return null;
  if ((await getActiveReleaseSha(layout)) !== null) return null;
  let profileStateRoot: string;
  try {
    const profileFile = await resolveHostAppsProfileFile({});
    profileStateRoot = (await readHostAppsProfile({ profileFile })).stateRoot;
  } catch {
    // tolerates: staged or unmanaged local run without an authoritative node profile issues no retired handoff.
    return null;
  }
  if (path.resolve(profileStateRoot) !== path.resolve(options.nodeStateRoot)) return null;
  return probeRetiredDeploymentHandoff({
    identity,
    runtimeRoot: layout.runtimeRoot,
    target: { mode: 'local' },
  });
}

export async function gateReleaseSources({
  options,
  layout,
  installed,
  operations,
  measure,
  gateProgressEnvironment,
}: {
  options: ReleaseOptions;
  layout: ReleaseLayout;
  installed: InstalledSources;
  operations: PrepareOperation[];
  measure: MeasurePreparation;
  gateProgressEnvironment?: Readonly<Record<string, string>>;
}): Promise<ReleaseSourcePreparation> {
  const { coldPrepare, prepareCache, releaseInventoryOperation } = installed;
  const prebuilt = installed.prebuilt ? { prebuilt: installed.prebuilt } : {};
  if (options.releaseArtifact) {
    return {
      mode: 'sources-prepared',
      gateEvidence: await adoptedArtifactGateEvidence(options.releaseArtifact, options),
      coldPrepare: false,
      prepareCache: null,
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
  /*
   * Gates execute on a bench whose coldness is a property rather than a claim.
   * Two benches qualify: this candidate — git worktree, linked environment,
   * frozen install — and the hosted runner of the transport run that is driving
   * this very release, which proves itself by binding its evidence to the
   * transport run id. A locally produced attestation can bind to neither and
   * was removed after it let a consumer release for days on gates that had only
   * ever passed thanks to leftover state.
   */
  const transportEvidence = await measure('transport-gate-evidence', () =>
    acceptTransportGateEvidence(options, layout),
  );
  const directSourceEvidence =
    transportEvidence &&
    (transportEvidence.schemaVersion === 3 || transportEvidence.schemaVersion === 4)
      ? transportEvidence
      : null;
  const gateWitness =
    transportEvidence?.schemaVersion === 2 && !evidenceCoversActivatedBytes(options)
      ? transportEvidence.provenance
      : null;
  if (gateWitness && transportEvidence) {
    operatorLine(
      `→ transport run ${gateWitness.runId} gated ${transportEvidence.gates.join(', ')} elsewhere; this build-in-place candidate is gated here, on the bytes it will serve`,
    );
  }
  if (transportEvidence?.schemaVersion === 2 && evidenceCoversActivatedBytes(options)) {
    operatorLine(
      `✓ gates executed by transport run ${transportEvidence.provenance.runId}: ${transportEvidence.gates.join(', ')}`,
    );
    return {
      mode: 'sources-prepared',
      ...prebuilt,
      gateEvidence: {
        mode: 'transport-executed',
        reason: 'gates executed by the transport run on an exact-SHA hosted checkout',
        gates: transportEvidence.gates,
        provenance: transportEvidence.provenance,
      },
      coldPrepare: coldPrepare,
      prepareCache: prepareCache,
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
  /*
   * A gate this node runs on the candidate must see the tree before its builds. A prewarm builds
   * only when the plan leaves this node no such gate, but it cannot know whether the source
   * gates' evidence will arrive: without it every gate of the plan runs here.
   */
  if (installed.prebuilt) {
    const here = resolveReleaseGateBatches(
      options.project,
      options.plan,
      'artifact',
      directSourceEvidence ? 'target' : undefined,
    ).flat();
    if (here.length > 0)
      throw new PrebuiltCandidateUnusable(
        `this node gates the candidate before its builds (${here.map((step) => step.id).join(', ')}), and the prewarm has built it`,
      );
  }
  const outputPresence = async (output: string): Promise<[string, boolean]> => [
    output,
    (await lstatOrNull(path.join(layout.releaseRoot, output))) !== null,
  ];
  const reusedOutputPresenceBeforeGates = new Map(
    await Promise.all((options.plan?.reusedOutputs ?? []).map(outputPresence)),
  );
  /*
   * A prebuilt candidate has no gate to run here, and a gate cache path may be one its build
   * wrote: restoring over it or publishing it as a tool's cache would change the candidate.
   */
  const gateCacheOutcomes = installed.prebuilt
    ? []
    : await measure('gate-cache-restore', () =>
        restoreGateCaches({
          project: options.project,
          releaseRoot: layout.releaseRoot,
          stateRoot: layout.stateRoot,
          runnerSha256: options.runnerSha256,
          planKind: options.plan?.kind ?? null,
          plannedGates: options.plan?.gates ?? null,
        }),
      );
  /*
   * Gates run once, on the bytes that will serve.
   *
   * When an artifact is adopted, those bytes were built and checked on the node
   * that packed them; running the gates again here would check a *different*
   * build, which is the defect that made the evidence belong to bytes nobody
   * activates. The artifact's own verification is what deployments in their place,
   * and it is stricter than a re-run: it proves the bytes are the same ones.
   */
  const runGates = async () => {
    let progressEnv = gateProgressEnvironment;
    if (progressEnv === undefined) {
      const isolation = await resolveReleaseProgressIsolation(options, Bun.env);
      if (isolation.mode !== 'ambient') {
        progressEnv = { [RUN_PROGRESS_ENVIRONMENT]: RUN_PROGRESS_DISABLED };
      }
    }
    const retiredHandoff = await probeLocalStageRetiredHandoff(options, layout);
    return withMaterializedRetiredHandoff(
      retiredHandoff,
      async (handoffEnv) =>
        runReleaseGateBatches({
          project: options.project,
          projectRoot: layout.releaseRoot,
          plan: options.plan,
          env: {
            ...(await gateEnvironmentFor(options)),
            ...(progressEnv ?? {}),
            ...handoffEnv,
          },
          // Cache restoration can replace candidate files, including a partial failed restore.
          alreadyExecuted:
            installed.generated && gateCacheOutcomes.length === 0
              ? [installed.generated]
              : [],
          /*
           * Only the gates that judge the artifact. One that queries the product
           * database is meaningless until the schema is applied, and running it
           * here failed *before* the stage that applies it — so a deliberately
           * empty database made the release unreachable from itself.
           */
          reading: 'artifact',
          ...(directSourceEvidence
            ? { executing: 'target', completedGates: directSourceEvidence.gates }
            : {}),
        }),
      { repositoryRoot: layout.releaseRoot },
    );
  };
  /* A hermetic candidate was never given the link; any other has it taken out while its gates run. */
  const executedGates = await measure('gate-execution', () =>
    resolveBuildMode(options.project) === 'portable-artifact'
      ? runGates()
      : withoutReleaseEnvironment(layout, runGates),
  );
  if (!installed.prebuilt)
    await measure('gate-cache-save', () =>
      saveGateCaches({
        project: options.project,
        releaseRoot: layout.releaseRoot,
        stateRoot: layout.stateRoot,
        runnerSha256: options.runnerSha256,
      }),
    );
  const gateCreatedReusedOutputs = (
    await Promise.all(
      [...reusedOutputPresenceBeforeGates].map(async ([output, existed]) =>
        !existed ? await captureGateCreatedOutput(layout.releaseRoot, output) : null,
      ),
    )
  ).filter((output): output is GateCreatedOutputEvidence => output !== null);
  return {
    mode: 'sources-prepared',
    ...prebuilt,
    gateEvidence: directSourceEvidence
      ? {
          mode: 'split-executed',
          reason:
            'source gates executed once on the direct operator bench; target-bound gates executed on the candidate',
          sourceGates: directSourceEvidence.gates,
          targetGates: executedGates,
          databaseGates: [],
          provenance: directSourceEvidence.provenance,
          sourceDigest: directSourceEvidence.sourceDigest,
          gatePlanDigest: directSourceEvidence.gatePlanDigest,
          runnerSha256: directSourceEvidence.runnerSha256,
          fallbackReason: null,
        }
      : {
          mode: 'executed',
          reason: gateWitness
            ? 'gates executed on the candidate this node built; the hosted run is recorded as a witness'
            : 'gates executed on the candidate',
          gates: executedGates,
          /* Filled by the stage that runs them, once the database is prepared. */
          databaseGates: [],
          ...(gateWitness ? { witness: gateWitness } : {}),
        },
    coldPrepare: coldPrepare,
    prepareCache: prepareCache,
    gateCaches: gateCacheOutcomes,
    buildInputFingerprints: await resolveBuildInputFingerprints(options, {
      allowPendingContent: true,
    }),
    buildCaches: [],
    gateCreatedReusedOutputs,
    releaseInventoryOperation,
    operations: [...operations],
  };
}
