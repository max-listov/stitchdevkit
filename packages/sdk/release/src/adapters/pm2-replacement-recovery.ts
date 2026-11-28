import { canonicalJson } from '../../../src/index.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import { createReleaseLayout } from '../engine/layout.ts';
import { readReleaseMetadata, writeReleaseMetadata } from '../engine/metadata.ts';
import { ReleaseOptionsSchema } from '../engine/options-schema.ts';
import type { ProcessActivationEvidence } from '../process/process-activation.ts';
import { assertPm2ReplacementResourcesReleased } from './pm2-replacement-probe.ts';

/** The failed candidate is authority; supplied stop evidence alone cannot authorize a restart. */
export async function reservePm2ReplacementRecovery(input: {
  context: ReleaseProcessContext;
  evidence: ProcessActivationEvidence;
}) {
  const replacements = input.evidence.operations
    .flatMap((operation) => operation.stops ?? [])
    .flatMap((stop) => (stop.replacement ? [stop.replacement] : []));
  if (!replacements.length) return undefined;
  const attempt = input.context.activation;
  if (
    attempt?.purpose !== 'activation' ||
    attempt.sha !== input.context.sha ||
    replacements.some(
      (proof) =>
        canonicalJson(proof.attempt) !== canonicalJson(attempt) ||
        proof.request.candidateSha !== input.context.sha,
    )
  )
    throw new Error('pm2-replacement-recovery-attempt-mismatch');
  const layout = createReleaseLayout(
    ReleaseOptionsSchema.parse({
      command: 'verify',
      sha: input.context.sha,
      project: input.context.project,
    }),
  );
  const metadata = await readReleaseMetadata(layout);
  const previousRestore = metadata.pm2PredecessorRestore;
  if (
    canonicalJson(metadata.processActivation) !== canonicalJson(input.evidence) ||
    metadata.sha !== input.context.sha ||
    previousRestore?.status === 'reserved' ||
    (previousRestore?.attemptId === attempt.attemptId &&
      previousRestore.activationId === attempt.activationId)
  )
    throw new Error('pm2-replacement-recovery-checkpoint-mismatch-or-consumed');
  for (const proof of replacements) await assertPm2ReplacementResourcesReleased(proof);
  // Reserve before the first restart. An interrupted/unknown restore requires inspection, never blind replay.
  await writeReleaseMetadata(layout, {
    ...metadata,
    pm2PredecessorRestore: {
      attemptId: attempt.attemptId,
      activationId: attempt.activationId,
      status: 'reserved',
      at: new Date().toISOString(),
    },
  });
  return async () => {
    const current = await readReleaseMetadata(layout);
    if (
      current.pm2PredecessorRestore?.attemptId !== attempt.attemptId ||
      current.pm2PredecessorRestore.activationId !== attempt.activationId ||
      current.pm2PredecessorRestore.status !== 'reserved'
    )
      throw new Error('pm2-replacement-recovery-reservation-changed');
    await writeReleaseMetadata(layout, {
      ...current,
      pm2PredecessorRestore: {
        attemptId: attempt.attemptId,
        activationId: attempt.activationId,
        status: 'restored',
        at: new Date().toISOString(),
      },
    });
  };
}
