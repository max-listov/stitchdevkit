import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import { prepareHostRequirements, runHostRequirements } from '../candidate.ts';
import { operatorLine } from '../command-output.ts';
import type { RehearsalReceipt } from '../evidence-schema.ts';
import { getActiveReleaseSha } from '../layout.ts';
import { ReleaseOptionsSchema } from '../options-schema.ts';
import {
  assertRetainedReceiptIntactForReseal,
  readRehearsalReceipt,
  staleRehearsalReceiptReason,
  validateRehearsalReceipt,
  writeRehearsalReceipt,
} from '../rehearsal-receipt.ts';
import { measureStageOperation } from '../stage-operations.ts';
import { preflightRelease } from '../stages/preflight.ts';
import type { ReleaseRunContext } from './context.ts';
import { adoptDatabaseTransition } from './database-stages.ts';
import { runRuntimeStage } from './runtime-admission.ts';
import { runStage } from './stage-runner.ts';

type HostRequirements = RehearsalReceipt['requirements'];
type Preflight = Awaited<ReturnType<typeof preflightRelease>>;

/** The runtime boundary a candidate is judged against, as the preflight and the host measure it now. */
interface RuntimeBoundary {
  migrationFingerprint: string | null;
  databaseTransition: unknown;
  requirements: unknown;
}

/**
 * Whether the boundary measured now differs from the one a candidate was sealed against.
 *
 * Canonical comparison, not `JSON.stringify`: the sealed side has been rebuilt by Zod in
 * schema field order, the fresh side is built in code order, and equality must not depend on
 * either. An absent sealed transition is the same fact as a null one.
 */
export function runtimeBoundaryDrifted(
  fresh: RuntimeBoundary,
  sealed: Omit<RuntimeBoundary, 'databaseTransition'> & { databaseTransition?: unknown },
): boolean {
  return (
    fresh.migrationFingerprint !== sealed.migrationFingerprint ||
    canonicalJson(fresh.databaseTransition) !==
      canonicalJson(sealed.databaseTransition ?? null) ||
    canonicalJson(fresh.requirements) !== canonicalJson(sealed.requirements)
  );
}

export const REHEARSED_BOUNDARY_DRIFT_MESSAGE =
  'Candidate runtime boundary drifted; rehearse again';

/**
 * Names the actions that exist, including the one that is a bare filesystem operation: "prepare
 * again" would name something the operator cannot do, because a re-run reads the same retained
 * candidate, recomputes the same preflight and stops at the same place.
 */
export const RETAINED_BOUNDARY_DRIFT_MESSAGE =
  'Retained candidate runtime boundary drifted: the migration, database ' +
  'transition or requirements moved under a candidate sealed before them. ' +
  'Re-running deploy reads the same candidate and stops here again. Widen ' +
  'the plan with --force-full, which re-prepares the candidate when it was ' +
  'sealed for a narrower one; if it was already sealed for this plan, run ' +
  '`discard-candidate --sha <sha>` on the node, which removes it only when ' +
  'nothing is standing on it, and the next prepare rebuilds it.';

/** Takes what a sealed candidate proves as the run's evidence. */
function adoptCandidateReceipt(
  context: ReleaseRunContext,
  receipt: RehearsalReceipt,
): void {
  context.candidateDigest = receipt.candidateDigest;
  context.candidateOutputTrees = receipt.outputTrees;
  context.verifiedReusedOutputBindings = receipt.reusedOutputBindings;
  context.artifactOperations = receipt.artifactOperations;
}

/**
 * Host requirements and the runtime preflight, run side by side in one stage, once every
 * requirement that prepares its capability has done so: the project's preflight command and a
 * probe that runs before activation may use what a preparation is still bringing in.
 *
 * The database transition the preflight read becomes the run's unless a stage already sealed one.
 */
export async function preflightHostAndRuntime(
  context: ReleaseRunContext,
  label: string,
): Promise<[HostRequirements, Preflight]> {
  const { options } = context;
  const [requirements, preflight] = await runRuntimeStage(
    context,
    'preflight',
    label,
    async (privateEnvironment) => {
      await prepareHostRequirements(options, privateEnvironment);
      return Promise.all([
        runHostRequirements(options, privateEnvironment),
        preflightRelease(options, privateEnvironment),
      ]);
    },
  );
  if (!context.sealedDatabaseTransition)
    adoptDatabaseTransition(context, preflight.databaseTransition);
  return [requirements, preflight];
}

/** `rehearse`: seal a promotable candidate and print its receipt for the transport. */
export function sealRehearsedCandidate(
  context: ReleaseRunContext,
  requirements: HostRequirements,
  preflight: Preflight,
): Promise<void> {
  return runStage(context, 'candidate', 'Seal promotable candidate', async () => {
    context.candidateSealReused = false;
    const receipt = await measureStageOperation('seal', () =>
      writeRehearsalReceipt(context.options, {
        requirements,
        preactivationProbes: preflight.preactivationProbes,
        probeAttempts: preflight.probeAttempts,
        probeAttemptEvidence: preflight.probeAttemptEvidence,
        migrationFingerprint: preflight.migrationFingerprint,
        databaseTransition: preflight.databaseTransition,
        resetDatabaseGates: true,
      }),
    );
    adoptCandidateReceipt(context, receipt);
    operatorLine(JSON.stringify({ rehearsalCandidate: receipt }));
  });
}

/**
 * `auto`: seal the candidate this run prepared, or take the retained seal when the candidate
 * was already prepared, and prove the seal validates as a deploy would.
 *
 * A retained seal is only as good as the boundary it was sealed against, so a seal that
 * predates a moved boundary stops the run here instead of activating on stale evidence.
 */
export function sealAndVerifyCandidate(
  context: ReleaseRunContext,
  requirements: HostRequirements,
  preflight: Preflight,
): Promise<void> {
  const { options } = context;
  return runStage(context, 'candidate', 'Seal and verify candidate', async () => {
    const retainedReceipt = context.candidateReused
      ? await measureStageOperation('retained-seal', () => readRehearsalReceipt(options))
      : null;
    const staleRetainedReceipt =
      retainedReceipt !== null &&
      staleRehearsalReceiptReason(retainedReceipt, options) !== null;
    const shouldResealRetained =
      staleRetainedReceipt &&
      (await getActiveReleaseSha(context.layout)) !== options.sha &&
      !runtimeBoundaryDrifted({ ...preflight, requirements }, retainedReceipt);
    if (shouldResealRetained) {
      await measureStageOperation('reseal-integrity', () =>
        assertRetainedReceiptIntactForReseal(options, retainedReceipt),
      );
    }
    const reusedReceipt = shouldResealRetained ? null : retainedReceipt;
    context.candidateSealReused = reusedReceipt !== null;
    const receipt =
      reusedReceipt ??
      (await measureStageOperation('seal', () =>
        writeRehearsalReceipt(options, {
          requirements,
          preactivationProbes: preflight.preactivationProbes,
          probeAttempts: preflight.probeAttempts,
          probeAttemptEvidence: preflight.probeAttemptEvidence,
          migrationFingerprint: preflight.migrationFingerprint,
          databaseTransition: context.sealedDatabaseTransition,
          resetDatabaseGates: !context.mutationBeforeBuild,
        }),
      ));
    adoptCandidateReceipt(context, receipt);
    if (!context.mutationBeforeBuild) {
      context.gateEvidence = receipt.gateEvidence;
    }
    const { deploymentInstall: _install, ...validationOptions } = options;
    const sealedOptions = ReleaseOptionsSchema.parse({
      ...validationOptions,
      command: 'deploy',
      candidateDigest: receipt.candidateDigest,
    });
    await measureStageOperation('seal-validation', () =>
      validateRehearsalReceipt(sealedOptions, {
        verifiedReusedOutputBindings: context.verifiedReusedOutputBindings,
        outputVerification: reusedReceipt
          ? { status: 'deferred-to-activation' }
          : { status: 'measured', outputTrees: receipt.outputTrees },
      }),
    );
    if (reusedReceipt && runtimeBoundaryDrifted({ ...preflight, requirements }, receipt))
      throw new Error(RETAINED_BOUNDARY_DRIFT_MESSAGE);
  });
}

/** `deploy`: validate the rehearsed candidate and prove the runtime boundary it was sealed against still holds. */
export function validateRehearsedCandidate(context: ReleaseRunContext): Promise<void> {
  const { options } = context;
  return runRuntimeStage(
    context,
    'candidate',
    'Validate rehearsed candidate',
    async (privateEnvironment) => {
      const receipt = await measureStageOperation('seal-validation', () =>
        validateRehearsalReceipt(options),
      );
      context.candidateSealReused = true;
      adoptDatabaseTransition(context, receipt.databaseTransition ?? null);
      adoptCandidateReceipt(context, receipt);
      context.gateEvidence = receipt.gateEvidence;
      context.buildInputFingerprints = receipt.buildInputFingerprints;
      context.candidateReused = true;
      const requirements = await measureStageOperation('host-requirements', async () => {
        await prepareHostRequirements(options, privateEnvironment);
        return runHostRequirements(options, privateEnvironment);
      });
      const preflight = await measureStageOperation('boundary-preflight', () =>
        preflightRelease(options, privateEnvironment),
      );
      if (runtimeBoundaryDrifted({ ...preflight, requirements }, receipt))
        throw new Error(REHEARSED_BOUNDARY_DRIFT_MESSAGE);
    },
  );
}
