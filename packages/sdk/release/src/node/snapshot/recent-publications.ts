import { lstat } from 'node:fs/promises';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../../src/fs-presence.ts';
import { ReleasePublicationIdentitySchema } from '../../contract/observation.ts';
import { settledDirectoryFingerprint } from '../../system/settled-directory.ts';
import { readObservationJournal } from '../observation/observation-journal.ts';
import {
  cursorOf,
  observationJournalTail,
  roots,
  sequenceOf,
} from '../observation/observation-journal-layout.ts';

/** How many of the newest publication transitions the snapshot folds. */
const RECENT_PUBLICATION_TRANSITIONS = 200;

const PublicationPayloadSchema = z.object({
  stage: z.string().min(1),
  state: z.enum(['running', 'verified', 'failed', 'superseded']),
  version: z.string().min(1),
  plannedStages: z.array(z.string().min(1)),
});

interface RecentPublication {
  readonly invocationId: string;
  readonly identity: z.infer<typeof ReleasePublicationIdentitySchema>;
  readonly sha: string;
  readonly version: string;
  readonly stage: string;
  /** `verified` only once the last planned stage is; a stage verified before it leaves the run running. */
  readonly state: 'running' | 'verified' | 'failed' | 'superseded';
  readonly updatedAt: string;
}

/**
 * The publications this machine made lately, newest first: the last transition of each run among
 * the newest records of the journal `publication-observe` writes.
 *
 * Not the ledger's fold (`readPublicationRuns`): that one starts at the oldest record and accepts
 * only cursors it handed out, so a bounded read of it answered with runs from months before, and
 * the whole fold of one publishing machine (twelve thousand records, 1370 runs) took seven seconds —
 * longer than a snapshot may take, and larger than one may be. A run that began before the window
 * is still named by its latest transition.
 */
export async function readRecentPublications(
  publicationRoot: string,
  window = RECENT_PUBLICATION_TRANSITIONS,
  nowMs: () => number = Date.now,
): Promise<readonly RecentPublication[]> {
  const memoKey = `${publicationRoot}\0${window}`;
  const fingerprint = await journalFingerprint(publicationRoot, nowMs());
  const memo = recentPublicationsMemo.get(memoKey);
  if (fingerprint !== null && memo?.fingerprint === fingerprint) return memo.value;
  const value = await foldRecentPublications(publicationRoot, window);
  recentPublicationsMemo.delete(memoKey);
  if (fingerprint !== null) {
    recentPublicationsMemo.set(memoKey, { fingerprint, value });
    if (recentPublicationsMemo.size > 8) {
      const oldest = recentPublicationsMemo.keys().next().value;
      if (oldest !== undefined) recentPublicationsMemo.delete(oldest);
    }
  }
  return value;
}

const recentPublicationsMemo = new Map<
  string,
  { fingerprint: string; value: readonly RecentPublication[] }
>();

/**
 * What the journal holds, as its directory and retention file say: a record is written by a rename
 * into `entries/` and retired by an unlink there, and either moves the directory (see
 * `settledDirectoryFingerprint`). A node snapshot read every nine seconds folded the same two
 * hundred records each time, a tenth of a second of a core per read.
 */
async function journalFingerprint(
  publicationRoot: string,
  nowMs: number,
): Promise<string | null> {
  const layout = roots(publicationRoot);
  const entries = await settledDirectoryFingerprint(layout.entries, nowMs);
  if (entries === null) return null;
  try {
    /* A journal that never discarded a record has no retention file; its absence is part of the fingerprint. */
    const retention = await orNullWhenAbsent(() =>
      lstat(layout.retention, { bigint: true }),
    );
    const retained = retention
      ? `${retention.dev}:${retention.ino}:${retention.mtimeNs}:${retention.ctimeNs}:${retention.size}`
      : 'none';
    return `${entries}\0${retained}`;
  } catch {
    // tolerates: an unreadable retention file is not fingerprinted; the fold reads it and answers as before.
    return null;
  }
}

async function foldRecentPublications(
  publicationRoot: string,
  window: number,
): Promise<readonly RecentPublication[]> {
  const tail = await observationJournalTail(roots(publicationRoot), null);
  if (tail.status !== 'ok' || tail.headCursor === null) return [];
  const from = Math.max(tail.discarded, sequenceOf(tail.headCursor) - window);
  const page = await readObservationJournal({
    runtimeRoot: publicationRoot,
    afterCursor: from > 0 ? cursorOf(from) : null,
    limit: window,
  });
  if (page.status !== 'ok') return [];
  const latest = new Map<string, RecentPublication>();
  for (const record of page.records) {
    const identity = ReleasePublicationIdentitySchema.safeParse(record.observation);
    const payload = PublicationPayloadSchema.safeParse(record.payload);
    if (!identity.success || !payload.success) continue;
    const { stage, state, version, plannedStages } = payload.data;
    latest.delete(record.invocationId);
    latest.set(record.invocationId, {
      invocationId: record.invocationId,
      identity: identity.data,
      sha: record.sha,
      version,
      stage,
      state: state === 'verified' && stage !== plannedStages.at(-1) ? 'running' : state,
      updatedAt: record.occurredAt,
    });
  }
  return [...latest.values()].reverse();
}
