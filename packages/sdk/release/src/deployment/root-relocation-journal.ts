import { canonicalJson } from '../../../src/index.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { readObservationJournal } from '../node/observation/observation-journal.ts';
import {
  discardedThrough,
  entryNames,
  journalHeadCursor,
  roots as observationJournalRoots,
  sequenceOf,
} from '../node/observation/observation-journal-layout.ts';
import type { IndexState } from '../node/observation/release-state-schema.ts';
import { formatDeploymentIdentity } from './root-safety.ts';

export type TargetJournalInspection =
  | {
      status: 'ok';
      recordCount: number;
      discarded: number;
      headCursor: string | null;
      eventIdAtCursor: string | null;
    }
  | { status: 'foreign'; owner?: ReleaseObservationIdentity; detail: string }
  | { status: 'corrupt'; detail: string };

const JOURNAL_SCAN_PAGE_LIMIT = 500;

/**
 * Scan every record in a target runtime root's release-observation journal to ensure it contains
 * no corrupt or foreign-identity entries and to inspect continuity at `expectedCursor`.
 */
export async function inspectTargetObservationJournal(input: {
  targetRuntimeRoot: string;
  identity: ReleaseObservationIdentity;
  expectedCursor: string | null;
}): Promise<TargetJournalInspection> {
  const layout = observationJournalRoots(input.targetRuntimeRoot);
  let discarded: number;
  let allNames: string[];
  try {
    [discarded, allNames] = await Promise.all([
      discardedThrough(layout),
      entryNames(layout.entries),
    ]);
  } catch (error) {
    return {
      status: 'corrupt',
      detail: `observation journal at ${input.targetRuntimeRoot} could not be read: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const headCursor = journalHeadCursor(allNames, discarded);
  const expectedKey = canonicalJson(input.identity);
  let afterCursor: string | null = null;
  let recordCount = 0;
  let eventIdAtCursor: string | null = null;
  for (;;) {
    let page: Awaited<ReturnType<typeof readObservationJournal>>;
    try {
      page = await readObservationJournal({
        runtimeRoot: input.targetRuntimeRoot,
        afterCursor,
        limit: JOURNAL_SCAN_PAGE_LIMIT,
      });
    } catch (error) {
      return {
        status: 'corrupt',
        detail: `observation journal at ${input.targetRuntimeRoot} is unreadable: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    if (page.status === 'corrupt-record') {
      return {
        status: 'corrupt',
        detail: `observation journal at ${input.targetRuntimeRoot} contains a corrupt record at ${page.cursor}`,
      };
    }
    if (page.status === 'expired-cursor') {
      return {
        status: 'corrupt',
        detail: `observation journal at ${input.targetRuntimeRoot} expired mid-scan`,
      };
    }
    for (const record of page.records) {
      recordCount += 1;
      if (canonicalJson(record.observation) !== expectedKey) {
        const parsedDeployment = ReleaseObservationIdentitySchema.safeParse(
          record.observation,
        );
        const described = parsedDeployment.success
          ? formatDeploymentIdentity(parsedDeployment.data)
          : `publication ${record.observation.projectId}`;
        return {
          status: 'foreign',
          ...(parsedDeployment.success ? { owner: parsedDeployment.data } : {}),
          detail: `${input.targetRuntimeRoot} holds observation journal records for ${described}, not ${formatDeploymentIdentity(input.identity)}`,
        };
      }
      if (input.expectedCursor !== null && record.cursor === input.expectedCursor) {
        eventIdAtCursor = record.eventId;
      }
    }
    if (page.records.length < JOURNAL_SCAN_PAGE_LIMIT || page.nextCursor === null) {
      break;
    }
    afterCursor = page.nextCursor;
  }
  return { status: 'ok', recordCount, discarded, headCursor, eventIdAtCursor };
}

/**
 * Compute the aligned `ownerCursor` for an observation checkpoint moved to a target root.
 * Preserves `previousCursor` only when the target journal retains that exact entry (matching
 * `eventId` when retained in the node index) past `discarded`; otherwise resets to `null`.
 */
export function nextCheckpointOwnerCursor(input: {
  state: IndexState;
  identity: ReleaseObservationIdentity;
  previousCursor: string | null;
  journal: Extract<TargetJournalInspection, { status: 'ok' }>;
}): string | null {
  const { previousCursor, journal } = input;
  if (previousCursor === null) return null;
  if (journal.recordCount === 0 || journal.headCursor === null) return null;
  const expectedSequence = sequenceOf(previousCursor);
  if (sequenceOf(journal.headCursor) < expectedSequence) return null;
  /*
   * `observationJournalTail` treats `after <= discarded` as `expired-cursor`.
   * When retention discarded through `previousCursor`, resetting to `null` starts cleanly at
   * `discarded + 1` without triggering a false gap on the first reconcile.
   */
  if (journal.discarded >= expectedSequence) return null;
  if (journal.eventIdAtCursor === null) return null;
  const expectedIdentityKey = canonicalJson(input.identity);
  const retainedAtCursor = input.state.records.find(
    (record) =>
      record.kind === 'event' &&
      canonicalJson(record.event.identity) === expectedIdentityKey &&
      record.event.ownerCursor === previousCursor,
  );
  if (
    retainedAtCursor?.kind === 'event' &&
    retainedAtCursor.event.eventId !== journal.eventIdAtCursor
  ) {
    return null;
  }
  return previousCursor;
}
