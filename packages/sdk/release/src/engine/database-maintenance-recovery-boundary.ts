import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { hashIdentityFiles, hashOutputTrees } from './candidate.ts';
import type { RehearsalReceipt, ReleaseMetadata } from './evidence-schema.ts';
import { createReleaseLayout } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';
import type { ReleaseAttempt } from './outcome-schema.ts';

/**
 * A checkpoint before candidate start cannot be inferred from a current symlink alone.
 * A retired release has no metadata: the retained attempt carries the activation record and
 * the sealed plan, so the same boundary is proven from them and the serving predecessor.
 */
export function assertPreActivationRecoveryBoundary(input: {
  sha: string;
  servingSha: string;
  attempt: ReleaseAttempt;
  metadata: ReleaseMetadata | null;
  servingMetadata: ReleaseMetadata;
  rehearsal: RehearsalReceipt;
  boundary?: 'command-refusal';
}) {
  const { sha, servingSha, attempt, metadata, servingMetadata, rehearsal } = input;
  const activation = attempt.processActivation;
  const progress = activation?.progress;
  if (input.boundary === 'command-refusal') {
    const unstarted =
      activation === null ||
      (activation.observation === 'complete' &&
        activation.observationFailure === undefined &&
        activation.servingGeneration !== 'target' &&
        progress?.candidateStart === 'not-attempted' &&
        progress.currentSwitch === 'not-attempted' &&
        !progress.activationCompleted &&
        !activation.operations.some((one) =>
          ['start-reload', 'readback', 'save'].includes(one.id),
        ) &&
        !activation.timeline?.targetReadyAt &&
        (activation.timeline?.trafficSwitches.length ?? 0) === 0);
    if (
      sha === servingSha ||
      attempt.stage !== 'migrate' ||
      attempt.previousSha !== servingSha ||
      attempt.currentSha !== servingSha ||
      rehearsal.expectedCurrentSha !== servingSha ||
      canonicalJson(attempt.plan) !== canonicalJson(rehearsal.plan) ||
      attempt.stages.some((one) => ['activate', 'verify'].includes(one.id)) ||
      !metadata ||
      metadata.previousSha !== servingSha ||
      metadata.activatedAt !== null ||
      metadata.processActivationIntent !== null ||
      canonicalJson(metadata.processActivation) !== canonicalJson(activation) ||
      (metadata.routeCheckpoints?.length ?? 0) > 0 ||
      !unstarted ||
      attempt.database.migrationsApplied ||
      attempt.database.seedExecuted ||
      !attempt.database.maintenance?.operations.some(
        (one) => one.id === 'migration-start',
      ) ||
      attempt.database.maintenance.operations.some((one) =>
        ['migrated', 'activated', 'verified', 'exit'].includes(one.id),
      ) ||
      attempt.content?.mutationApplied ||
      (attempt.contentProgress &&
        ['applying', 'verified'].includes(attempt.contentProgress.status) &&
        attempt.contentProgress.changes.length > 0) ||
      servingMetadata.sha !== servingSha ||
      !servingMetadata.activatedAt ||
      !servingMetadata.processActivation ||
      servingMetadata.processActivationIntent !== null
    )
      throw new Error(
        'Database recovery does not prove a refused migration command before candidate activation',
      );
    return;
  }
  const intent = metadata
    ? metadata.processActivationIntent
    : activation && {
        planDigest: activation.planDigest,
        previousBindings: activation.predecessorBindings,
        actions: activation.actions,
        before: activation.before,
      };
  const previous = servingMetadata.processActivation;
  if (
    sha === servingSha ||
    attempt.previousSha !== servingSha ||
    attempt.currentSha !== servingSha ||
    rehearsal.expectedCurrentSha !== servingSha ||
    (metadata &&
      (metadata.previousSha !== servingSha || metadata.activatedAt !== null)) ||
    !intent ||
    progress?.candidateStart !== 'not-attempted' ||
    progress.currentSwitch !== 'not-attempted' ||
    progress.activationCompleted ||
    !activation ||
    activation.observation !== 'complete' ||
    activation.observationFailure !== undefined ||
    activation.servingGeneration === 'target' ||
    activation.operations.some((operation) =>
      ['start-reload', 'readback', 'save'].includes(operation.id),
    ) ||
    activation.timeline?.targetReadyAt ||
    (activation.timeline?.trafficSwitches.length ?? 0) > 0 ||
    (metadata &&
      ((metadata.routeCheckpoints?.length ?? 0) > 0 ||
        !metadata.processActivation ||
        canonicalJson(activation) !== canonicalJson(metadata.processActivation))) ||
    !activation.predecessorBindings ||
    intent.planDigest !== canonicalDigest(rehearsal.plan) ||
    activation.planDigest !== intent.planDigest ||
    canonicalJson(activation.predecessorBindings) !==
      canonicalJson(intent.previousBindings) ||
    canonicalJson(activation.actions) !== canonicalJson(intent.actions) ||
    canonicalJson(activation.before) !== canonicalJson(intent.before) ||
    !attempt.database.migrationsApplied ||
    attempt.database.mutationPossible ||
    !attempt.database.maintenance?.operations.some((one) => one.id === 'migrated') ||
    attempt.content?.mutationApplied ||
    (attempt.contentProgress &&
      ['applying', 'verified'].includes(attempt.contentProgress.status) &&
      attempt.contentProgress.changes.length > 0) ||
    servingMetadata.sha !== servingSha ||
    !servingMetadata.activatedAt ||
    !previous ||
    servingMetadata.processActivationIntent !== null ||
    canonicalJson(intent.previousBindings) !== canonicalJson(previous.bindings)
  )
    throw new Error(
      'Database recovery does not prove a completed SQL boundary before candidate activation',
    );
}

/**
 * The sealed identity files of the candidate: sources, lockfile and migrations. A tree rebuilt
 * from the repository proves these; build outputs are not reproducible and stay unclaimed.
 */
export async function assertRecoveryIdentityFiles(
  releaseRoot: string,
  receipt: RehearsalReceipt,
) {
  for (const name of [
    ...Object.keys(receipt.identityFiles),
    ...Object.keys(receipt.outputTrees),
  ]) {
    if (path.isAbsolute(name) || name.split('/').includes('..'))
      throw new Error('Database recovery sealed path escapes the candidate');
  }
  if (
    canonicalJson(
      await hashIdentityFiles(releaseRoot, Object.keys(receipt.identityFiles)),
    ) !== canonicalJson(receipt.identityFiles)
  )
    throw new Error('Database recovery candidate identity files changed after rehearsal');
}

/** Recovery reads a historical seal; its expiration or engine version does not rewrite SQL history. */
export async function assertRecoveryCandidateBytes(
  options: ReleaseOptions,
  receipt: RehearsalReceipt,
) {
  const layout = createReleaseLayout(options);
  await assertRecoveryIdentityFiles(layout.releaseRoot, receipt);
  if (
    canonicalJson(
      await hashOutputTrees(layout.releaseRoot, Object.keys(receipt.outputTrees), {
        project: options.project,
      }),
    ) !== canonicalJson(receipt.outputTrees)
  )
    throw new Error('Database recovery candidate outputs changed after rehearsal');
}
