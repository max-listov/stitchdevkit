import type { TaskResultPublicationProof } from '../../../quality/src/task-result-contract.ts';
import { readObservationEventById } from '../node/observation/observation-journal.ts';
import {
  type ReleasePublicationEvent,
  ReleasePublicationEventSchema,
} from '../publication/observation-contract.ts';
import { verifyTaskResultBuildProof } from './task-result-build.ts';

export async function readDurableTaskResultPublicationEvent(
  root: string,
  eventId: string,
): Promise<ReleasePublicationEvent> {
  const record = await readObservationEventById(root, eventId);
  if (!record) throw new Error('task-result-publication-event-unavailable');
  const { cursor: _cursor, schemaVersion: _schemaVersion, ...event } = record;
  return ReleasePublicationEventSchema.parse(event);
}
export async function assertTaskResultPublicationChain(
  root: string,
  proof: TaskResultPublicationProof,
): Promise<void> {
  const [frozen, published] = await Promise.all([
    readDurableTaskResultPublicationEvent(root, proof.buildEventId),
    readDurableTaskResultPublicationEvent(root, proof.publicationEventId),
  ]);
  const build = proof.build;
  if (
    published.payload.state !== 'verified' ||
    published.payload.stage !== published.payload.plannedStages.at(-1) ||
    published.payload.transitionOrdinal !== published.payload.plannedStages.length ||
    frozen.payload.state !== 'running' ||
    frozen.invocationId !== published.invocationId ||
    frozen.sha !== published.sha ||
    frozen.observation.projectId !== published.observation.projectId ||
    frozen.observation.registry !== published.observation.registry ||
    frozen.observation.packageName !== published.observation.packageName ||
    frozen.payload.version !== published.payload.version
  )
    throw new Error('task-result-publication-durable-chain-mismatch');
  if (
    published.observation.projectId !== build.project ||
    published.observation.registry !== build.registry ||
    published.observation.packageName !== build.package ||
    published.payload.version !== build.version ||
    published.sha !== build.sourceSha ||
    !frozen.payload.evidence.taskResultBuilds
      ?.map(verifyTaskResultBuildProof)
      .some((candidate) => candidate.digest === build.digest)
  )
    throw new Error('task-result-publication-frozen-composition-mismatch');
  if (
    Date.parse(frozen.occurredAt) > Date.parse(proof.registryReceipt.publishedAt) ||
    Date.parse(frozen.occurredAt) < Date.parse(build.frozenAt) ||
    Date.parse(published.occurredAt) < Date.parse(proof.registryReceipt.publishedAt)
  )
    throw new Error('task-result-publication-durable-order-invalid');
}
