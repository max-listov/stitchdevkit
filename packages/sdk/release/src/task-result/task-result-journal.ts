import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { parseBacklogReference } from '../../../quality/src/backlog-reference.ts';
import {
  type TaskResultBuildProof,
  type TaskResultPublicationPage,
  TaskResultPublicationPageSchema,
  type TaskResultPublicationProof,
  type TaskResultTaskIdentity,
} from '../../../quality/src/task-result-contract.ts';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import type { ObservationJournalRecord } from '../node/observation/observation-event-input.ts';
import {
  readObservationEventById,
  readObservationJournal,
} from '../node/observation/observation-journal.ts';
import {
  discardedThrough,
  roots,
} from '../node/observation/observation-journal-layout.ts';
import {
  appendPublicationEvent,
  type PublicationRunDeclaration,
  type PublicationTransition,
  publicationEventId,
} from '../publication/observation.ts';
import {
  ReleasePublicationEventPayloadSchema,
  ReleasePublicationEventSchema,
} from '../publication/observation-contract.ts';
import { verifyTaskResultBuildProof } from './task-result-build.ts';
import { assertTaskResultPublicationChain } from './task-result-chain.ts';
import { verifyTaskResultPublicationProof } from './task-result-publication.ts';

function coordinatesMatch(run: PublicationRunDeclaration, proof: TaskResultBuildProof) {
  return (
    run.identity.projectId === proof.project &&
    run.identity.registry === proof.registry &&
    run.identity.packageName === proof.package &&
    run.version === proof.version &&
    run.sha === proof.sourceSha
  );
}
/** Frozen composition is written to the existing private publication journal before publication. */
export async function appendTaskResultBuildEvidence(input: {
  root: string;
  run: PublicationRunDeclaration;
  transition: PublicationTransition;
  builds: TaskResultBuildProof[];
}): Promise<ObservationJournalRecord> {
  const builds = z
    .array(z.unknown())
    .min(1)
    .max(64)
    .parse(input.builds)
    .map(verifyTaskResultBuildProof);
  if (
    input.transition.state !== 'running' ||
    builds.some((build) => !coordinatesMatch(input.run, build))
  )
    throw new Error('task-result-build-publication-identity-mismatch');
  return appendPublicationEvent({
    root: input.root,
    run: { ...input.run, evidence: { ...input.run.evidence, taskResultBuilds: builds } },
    transition: {
      ...input.transition,
      transitionKey: `task-builds:${canonicalDigest(builds.map((build) => build.digest).sort())}`,
    },
  });
}
/** Attach only verified byte-bound mappings to one terminal, durable publication event. */
export async function appendTaskResultPublicationEvidence(input: {
  root: string;
  publicationEventId: string;
  proofs: TaskResultPublicationProof[];
}): Promise<ObservationJournalRecord> {
  const proofs = z
    .array(z.unknown())
    .min(1)
    .max(64)
    .parse(input.proofs)
    .map(verifyTaskResultPublicationProof);
  for (const proof of proofs) {
    if (proof.publicationEventId !== input.publicationEventId)
      throw new Error('task-result-publication-event-pointer-mismatch');
    await assertTaskResultPublicationChain(input.root, proof);
  }
  if (
    new Set(proofs.map((proof) => canonicalDigest(proof.build.result))).size !==
    proofs.length
  )
    throw new Error('task-result-publication-duplicate-result');
  const record = await readObservationEventById(input.root, input.publicationEventId);
  if (!record) throw new Error('task-result-publication-event-unavailable');
  const { cursor: _cursor, schemaVersion: _version, ...eventInput } = record;
  const event = ReleasePublicationEventSchema.parse(eventInput);
  if (
    event.payload.state !== 'verified' ||
    event.payload.stage !== event.payload.plannedStages.at(-1) ||
    event.payload.transitionOrdinal !== event.payload.plannedStages.length
  )
    throw new Error('task-result-publication-not-terminal-verified');
  const run: PublicationRunDeclaration = {
    ...(event.payload.releaseIntent
      ? { releaseIntent: event.payload.releaseIntent }
      : {}),
    ...(event.payload.releaseContent
      ? { releaseContent: event.payload.releaseContent }
      : {}),
    identity: event.observation,
    invocationId: event.invocationId,
    sha: event.sha,
    version: event.payload.version,
    tag: event.payload.tag,
    plannedStages: event.payload.plannedStages,
    ...(event.payload.productRelease
      ? { productRelease: event.payload.productRelease }
      : {}),
    evidence: { ...event.payload.evidence, taskResults: proofs },
  };
  if (proofs.some((proof) => !coordinatesMatch(run, proof.build)))
    throw new Error('task-result-publication-identity-mismatch');
  const key = canonicalDigest(
    proofs
      .map((proof) => ({
        result: proof.build.result,
        buildDigest: proof.build.digest,
        authority: proof.registryReceipt.authority,
        receiptId: proof.registryReceipt.receiptId,
        archiveDigest: proof.registryReceipt.archiveDigest,
        publishedAt: proof.registryReceipt.publishedAt,
      }))
      .sort((a, b) => a.buildDigest.localeCompare(b.buildDigest)),
  );
  const existing = await readObservationEventById(
    input.root,
    publicationEventId({
      invocationId: run.invocationId,
      stage: event.payload.stage,
      state: 'verified',
      transitionOrdinal: event.payload.transitionOrdinal,
      transitionKey: `task-results:${key}`,
    }),
  );
  if (existing) {
    const retained = ReleasePublicationEventPayloadSchema.parse(
      existing.payload,
    ).evidence.taskResults?.map(verifyTaskResultPublicationProof);
    if (!retained) throw new Error('task-result-publication-mapping-not-stored');
    const bindings = (values: TaskResultPublicationProof[]) =>
      values
        .map(verifyTaskResultPublicationProof)
        .map(
          ({ verifiedAt: _verifiedAt, digest: _digest, registryReceipt, ...binding }) => {
            const { observedAt: _observedAt, ...receipt } = registryReceipt;
            return { ...binding, registryReceipt: receipt };
          },
        )
        .sort((a, b) => a.build.digest.localeCompare(b.build.digest));
    if (canonicalDigest(bindings(retained)) !== canonicalDigest(bindings(proofs)))
      throw new Error('task-result-publication-retained-proof-mismatch');
    for (const proof of retained)
      await assertTaskResultPublicationChain(input.root, proof);
    // The first successful verification owns its time and proof bytes. A fresh
    // observation of the same immutable registry artifact is an idempotent retry.
    return existing;
  }
  return appendPublicationEvent({
    root: input.root,
    run,
    transition: {
      stage: event.payload.stage,
      state: 'verified',
      transitionOrdinal: event.payload.transitionOrdinal,
      occurredAt:
        proofs
          .map((proof) => proof.verifiedAt)
          .sort()
          .at(-1) ?? event.occurredAt,
      transitionKey: `task-results:${key}`,
      durationMs: event.payload.durationMs,
    },
  });
}
function resolvedPublishedWorkItems(
  releaseIntent: z.infer<typeof ReleasePublicationEventPayloadSchema>['releaseIntent'],
): TaskResultTaskIdentity[] {
  if (releaseIntent?.workItems.status !== 'declared') return [];
  const seen = new Set<string>();
  const collected: TaskResultTaskIdentity[] = [];
  const push = (identity: TaskResultTaskIdentity) => {
    const key = JSON.stringify(identity);
    if (seen.has(key)) return;
    seen.add(key);
    collected.push(identity);
  };
  for (const item of releaseIntent.workItems.items) {
    if (item.snapshot.lifecycle !== 'resolved') continue;
    if (z.uuid().safeParse(item.workItemId).success) {
      push({ kind: 'work-item', id: item.workItemId });
    }
    if (item.locator !== undefined) {
      const basename = path.posix.basename(item.locator);
      const address = `${item.repositoryId}:${basename}`;
      const ref = parseBacklogReference(address);
      if (ref.ok && ref.reference.kind === 'foreign-task') {
        push({ kind: 'task-address', address });
      }
    }
  }
  return collected;
}

/** One bounded page of the canonical journal, including publications with no task mapping. */
export async function readTaskResultPublicationPage(input: {
  root: string;
  cursor?: string | null;
  limit?: number;
}): Promise<TaskResultPublicationPage> {
  const unavailable = (
    reason:
      | 'history-unavailable'
      | 'history-expired'
      | 'history-corrupt'
      | 'unsupported-schema'
      | 'incomplete-link',
  ): TaskResultPublicationPage => ({
    status: 'unavailable',
    schema: 'task-result-publications/v1',
    reason,
    detail: reason,
  });
  if (!path.isAbsolute(input.root)) return unavailable('history-unavailable');
  try {
    const metadata = await lstat(roots(input.root).journalRoot);
    if (!metadata.isDirectory() || metadata.isSymbolicLink())
      return unavailable('history-unavailable');
    const historyComplete = (await discardedThrough(roots(input.root))) === 0;
    const page = await readObservationJournal({
      runtimeRoot: input.root,
      afterCursor: input.cursor,
      limit: input.limit,
    });
    if (page.status !== 'ok')
      return unavailable(
        page.status === 'expired-cursor' ? 'history-expired' : 'history-corrupt',
      );
    const publications = [];
    for (const record of page.records) {
      if (
        record.eventType.startsWith('release.publication/') &&
        record.eventType !== 'release.publication/v1'
      )
        return unavailable('unsupported-schema');
      if (record.eventType !== 'release.publication/v1') continue;
      const { cursor: _cursor, schemaVersion: _version, ...eventInput } = record;
      const parsed = ReleasePublicationEventSchema.safeParse(eventInput);
      if (!parsed.success) return unavailable('unsupported-schema');
      const event = parsed.data;
      if (event.payload.state !== 'verified') continue;
      const stageIndex = event.payload.plannedStages.indexOf(event.payload.stage);
      if (event.payload.transitionOrdinal !== stageIndex + 1)
        return unavailable('incomplete-link');
      if (stageIndex < event.payload.plannedStages.length - 1) {
        // Publishers may verify each checkpoint. Only the final checkpoint publishes.
        if (event.payload.evidence.taskResults !== undefined)
          return unavailable('incomplete-link');
        continue;
      }
      let taskResults: TaskResultPublicationProof[] | undefined;
      try {
        taskResults = event.payload.evidence.taskResults?.map(
          verifyTaskResultPublicationProof,
        );
        for (const proof of taskResults ?? [])
          await assertTaskResultPublicationChain(input.root, proof);
      } catch {
        return unavailable('incomplete-link');
      }
      const workItems = resolvedPublishedWorkItems(event.payload.releaseIntent);
      const publication = {
        project: event.observation.projectId,
        registry: event.observation.registry,
        package: event.observation.packageName,
        version: event.payload.version,
        sourceSha: event.sha,
        ...(taskResults ? { taskResults } : {}),
        ...(workItems.length > 0 ? { workItems } : {}),
      };
      if (
        taskResults?.some(
          (proof) =>
            !coordinatesMatch(
              {
                identity: event.observation,
                invocationId: event.invocationId,
                sha: event.sha,
                version: event.payload.version,
                plannedStages: event.payload.plannedStages,
              },
              proof.build,
            ),
        )
      )
        return unavailable('incomplete-link');
      publications.push(publication);
    }
    const result = TaskResultPublicationPageSchema.safeParse({
      status: 'ok',
      schema: 'task-result-publications/v1',
      publications,
      nextCursor: page.nextCursor,
      complete: page.complete,
      historyComplete,
    });
    return result.success ? result.data : unavailable('unsupported-schema');
  } catch {
    return unavailable('history-unavailable');
  }
}
