import { ReleasePublicationEventPayloadSchema } from '../publication/observation-contract.ts';
import { verifyTaskResultBuildProof } from './task-result-build.ts';
import { readDurableTaskResultPublicationEvent } from './task-result-chain.ts';
import { appendTaskResultPublicationEvidence } from './task-result-journal.ts';
import {
  type TaskResultPublicationVerification,
  type TaskResultRegistryObserver,
  verifyPublishedTaskResults,
  verifyTaskResultPublicationProof,
} from './task-result-publication.ts';

/** Resume from immutable journal coordinates, observe actual registry bytes, and append idempotently. */
export async function observeTaskResultPublication(input: {
  root: string;
  buildEventId: string;
  publicationEventId: string;
  registryObserver: TaskResultRegistryObserver;
  now?: () => Date;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<TaskResultPublicationVerification & { cursor?: string }> {
  const frozen = await readDurableTaskResultPublicationEvent(
    input.root,
    input.buildEventId,
  );
  const published = await readDurableTaskResultPublicationEvent(
    input.root,
    input.publicationEventId,
  );
  if (
    frozen.payload.state !== 'running' ||
    published.payload.state !== 'verified' ||
    frozen.invocationId !== published.invocationId ||
    frozen.sha !== published.sha ||
    !frozen.payload.evidence.taskResultBuilds
  )
    throw new Error('task-result-publication-frozen-chain-unavailable');
  const verification = await verifyPublishedTaskResults({
    builds: frozen.payload.evidence.taskResultBuilds.map(verifyTaskResultBuildProof),
    buildEventId: input.buildEventId,
    publicationEventId: input.publicationEventId,
    registryObserver: input.registryObserver,
    ...(input.now ? { now: input.now } : {}),
    ...(input.signal ? { signal: input.signal } : {}),
    ...(input.timeoutMs ? { timeoutMs: input.timeoutMs } : {}),
  });
  if (verification.status !== 'verified') return verification;
  const record = await appendTaskResultPublicationEvidence({
    root: input.root,
    publicationEventId: input.publicationEventId,
    proofs: verification.proofs,
  });
  const stored = ReleasePublicationEventPayloadSchema.parse(record.payload).evidence
    .taskResults;
  if (!stored) throw new Error('task-result-publication-mapping-not-stored');
  return {
    status: 'verified',
    proofs: stored.map(verifyTaskResultPublicationProof),
    cursor: record.cursor,
  };
}
