import { type ActiveEpochJournal, epochDueEntry } from '../../../src/epoch-journal.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import { windowGaps } from './context.ts';
import {
  type BaselineMismatch,
  compareJournalToBaseline,
  describeMismatch,
} from './journals.ts';
import type { EpochNodeClient } from './remote.ts';

const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;

/** `11d 4h`, `5h 12m`, `3m`: the two largest units that are not zero. */
function formatAge(milliseconds: number): string {
  const minutes = Math.max(0, Math.floor(milliseconds / MS_PER_MINUTE));
  const hours = Math.floor(minutes / MINUTES_PER_HOUR);
  const days = Math.floor(hours / HOURS_PER_DAY);
  if (days > 0) return `${days}d ${hours % HOURS_PER_DAY}h`;
  if (hours > 0) return `${hours}h ${minutes % MINUTES_PER_HOUR}m`;
  return `${minutes}m`;
}

interface EpochStatus {
  epochId: string;
  scope: string;
  startedAt: string;
  ageMs: number;
  serving: { releaseSha: string; activatedAt: string; ageMs: number };
  slices: number;
  lastSliceAt: string | null;
  nextDueAt: string;
  due: boolean;
  /** Null with `daysCleanUnknown` naming why: a log not read in full is not a clean one. */
  daysClean: number | null;
  daysCleanUnknown: string | null;
  /** Sources and files the window could not read in full, each with its reason. */
  gaps: string[];
  mismatches: BaselineMismatch[];
}

/** Age of the epoch and of the serving release, the slice rhythm, and how long the logs have been quiet. */
export async function readEpochStatus(input: {
  journal: ActiveEpochJournal;
  client: EpochNodeClient;
  identity?: ReleaseObservationIdentity;
  now: Date;
}): Promise<EpochStatus> {
  const { journal, client, identity, now } = input;
  const serving = await client.subject();
  const baseline = await client.baseline();
  const initialMismatches = compareJournalToBaseline(journal, baseline, identity);
  const window =
    baseline && initialMismatches.length === 0
      ? await client.window(now.toISOString())
      : null;
  const windowMismatches = window
    ? compareJournalToBaseline(journal, window.baseline, identity)
    : [];
  const mismatches = window ? windowMismatches : initialMismatches;
  const trustedWindow = window && windowMismatches.length === 0 ? window : null;
  const daysCleanUnknown = trustedWindow
    ? trustedWindow.window.daysCleanUnknown
    : baseline === null
      ? 'no baseline on the host'
      : initialMismatches.length > 0
        ? 'host baseline does not match the journal'
        : 'host baseline changed before the window was read';
  const due = epochDueEntry(journal, now);
  return {
    epochId: journal.header.epochId,
    scope: journal.header.scope,
    startedAt: journal.header.startedAt,
    ageMs: now.getTime() - Date.parse(journal.header.startedAt),
    serving: {
      releaseSha: serving.releaseSha,
      activatedAt: serving.activatedAt,
      ageMs: now.getTime() - Date.parse(serving.activatedAt),
    },
    slices: due.slices,
    lastSliceAt: due.lastSliceAt,
    nextDueAt: due.dueAt,
    due: due.due,
    daysClean: trustedWindow?.window.daysClean ?? null,
    daysCleanUnknown,
    gaps: trustedWindow ? windowGaps(trustedWindow) : [],
    mismatches,
  };
}

const SHORT_SHA = 7;

export function renderEpochStatus(status: EpochStatus): string {
  const lines = [
    `epoch ${status.epochId} (${status.scope}) started ${status.startedAt}, age ${formatAge(status.ageMs)}`,
    `release ${status.serving.releaseSha.slice(0, SHORT_SHA)} serving since ${status.serving.activatedAt}, age ${formatAge(status.serving.ageMs)}`,
    `slices ${status.slices}, last ${status.lastSliceAt ?? 'none'}`,
    `next slice ${status.due ? 'DUE' : 'due'} ${status.nextDueAt}`,
    `days clean ${status.daysClean ?? `unknown (${status.daysCleanUnknown})`}`,
    ...status.gaps.map((gap) => `not read: ${gap}`),
    status.mismatches.length === 0
      ? 'journal matches the host baseline'
      : `journal and host baseline DIFFER: ${status.mismatches.map(describeMismatch).join('; ')}`,
  ];
  return `${lines.join('\n')}\n`;
}
