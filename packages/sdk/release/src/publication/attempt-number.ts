import {
  type ReleaseAttemptNumber,
  ReleaseAttemptNumberSchema,
} from '../../../src/release-observability.ts';
import { readSelectedObservationRecords } from '../node/observation/observation-journal.ts';
import {
  observationJournalTail,
  roots,
  sequenceOf,
} from '../node/observation/observation-journal-layout.ts';

const PUBLICATION_ATTEMPT_TAIL_LIMIT = 5_000;

interface FoldedPublicationAttempt {
  invocationId: string;
  state: string;
  attemptNumber?: number;
  published: boolean;
  firstSequence: number;
}

/**
 * Compute the 1-based attempt number for a package publication target `(projectId, registry,
 * packageName)` by walking the tail of the publication journal backwards to the latest `verified`
 * run.
 *
 * Counts distinct prior `failed`, `superseded` or unclosed `running` runs for the same target.
 * If `currentInvocationId` already recorded an `attemptNumber`, reuses it idempotently. Returns
 * `undefined` when the journal is unreadable or exceeds the tail window without reaching a
 * `verified` anchor.
 */
export async function resolveNextPublicationAttemptNumber(input: {
  root: string;
  identity: { projectId: string; registry: string; packageName: string };
  currentInvocationId?: string;
  tailLimit?: number;
}): Promise<ReleaseAttemptNumber | undefined> {
  const limit = input.tailLimit ?? PUBLICATION_ATTEMPT_TAIL_LIMIT;
  try {
    const layout = roots(input.root);
    const tail = await observationJournalTail(layout, null);
    if (tail.status !== 'ok') return undefined;
    if (tail.names.length === 0) {
      return tail.discarded === 0 ? 1 : undefined;
    }
    const truncated = tail.names.length > limit;
    const selected = truncated ? tail.names.slice(-limit) : tail.names;
    const page = await readSelectedObservationRecords(
      layout,
      selected,
      selected.length,
      null,
    );
    if (page.status !== 'ok') return undefined;

    const runs = new Map<string, FoldedPublicationAttempt>();
    for (const record of page.records) {
      if (record.eventType !== 'release.publication/v1') continue;
      if (!('kind' in record.observation) || record.observation.kind !== 'publication') {
        continue;
      }
      if (
        record.observation.projectId !== input.identity.projectId ||
        record.observation.registry !== input.identity.registry ||
        record.observation.packageName !== input.identity.packageName
      ) {
        continue;
      }
      const state = Reflect.get(record.payload, 'state');
      if (typeof state !== 'string') continue;
      const existing = runs.get(record.invocationId);
      const rawAttempt = Reflect.get(record.payload, 'attemptNumber');
      const attemptNumber =
        typeof rawAttempt === 'number' && Number.isInteger(rawAttempt)
          ? rawAttempt
          : existing?.attemptNumber;
      const sequence = sequenceOf(record.cursor);
      runs.set(record.invocationId, {
        invocationId: record.invocationId,
        state,
        ...(attemptNumber === undefined ? {} : { attemptNumber }),
        published:
          existing?.published === true ||
          typeof Reflect.get(record.payload, 'publishedAt') === 'string',
        firstSequence:
          existing === undefined ? sequence : Math.min(existing.firstSequence, sequence),
      });
    }

    if (input.currentInvocationId !== undefined) {
      const current = runs.get(input.currentInvocationId);
      if (current?.attemptNumber !== undefined) {
        const parsed = ReleaseAttemptNumberSchema.safeParse(current.attemptNumber);
        if (parsed.success) return parsed.data;
      }
    }

    const ordered = [...runs.values()]
      .filter((entry) => entry.invocationId !== input.currentInvocationId)
      .sort((left, right) => left.firstSequence - right.firstSequence);

    let priorFailures = 0;
    let sawVerified = false;
    for (let index = ordered.length - 1; index >= 0; index -= 1) {
      const entry = ordered[index];
      if (!entry) continue;
      /* A release whose version came out and whose last part never ran is no failed try of the next one. */
      if (entry.state === 'verified' || (entry.published && entry.state !== 'failed')) {
        sawVerified = true;
        break;
      }
      if (
        entry.state === 'failed' ||
        entry.state === 'superseded' ||
        entry.state === 'running'
      ) {
        priorFailures += 1;
      }
    }
    if (!sawVerified && (truncated || tail.discarded > 0)) {
      return undefined;
    }
    const parsed = ReleaseAttemptNumberSchema.safeParse(priorFailures + 1);
    return parsed.success ? parsed.data : undefined;
  } catch {
    // tolerates: unreadable publication journal leaves attemptNumber honestly absent instead of blocking publication
    return undefined;
  }
}
