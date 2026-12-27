import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { type SequencedJournal, sequencedJournal } from '../system/sequenced-journal.ts';
import {
  type HostAppFailureEvent,
  HostAppFailureEventSchema,
} from './contract-events.ts';

export const MAX_SLICE_BYTES = 1_048_576;

export const MAX_SLICE_ITEMS = 1_000;

export function digest(value: unknown): string {
  return canonicalDigest(value);
}

/* One journal per directory and bound, so a reader keeps what it parsed while the files stand still. */
const failureJournals = new Map<string, SequencedJournal<HostAppFailureEvent>>();

function failureJournal(
  stateRoot: string,
  maximumJournalBytes?: number,
): SequencedJournal<HostAppFailureEvent> {
  const key = `${stateRoot}\0${maximumJournalBytes ?? ''}`;
  const existing = failureJournals.get(key);
  if (existing) return existing;
  const journal = openFailureJournal(stateRoot, maximumJournalBytes);
  failureJournals.set(key, journal);
  return journal;
}

function openFailureJournal(stateRoot: string, maximumJournalBytes?: number) {
  return sequencedJournal<HostAppFailureEvent>({
    directory: path.join(stateRoot, 'failure-events'),
    schema: HostAppFailureEventSchema,
    fileMode: 0o640,
    directoryMode: 0o750,
    ...(maximumJournalBytes !== undefined ? { maximumJournalBytes } : {}),
  });
}

export async function readFailureJournal(
  stateRoot: string,
): Promise<
  | { status: 'ok'; events: HostAppFailureEvent[] }
  | { status: 'corrupt'; detail: string }
  | { status: 'incompatible-contract'; detail: string }
  | { status: 'unavailable'; detail?: string }
> {
  const read = await failureJournal(stateRoot).read();
  return read.status === 'ok' ? { status: 'ok', events: read.records } : read;
}

export async function appendFailureEvent(input: {
  stateRoot: string;
  maximumJournalBytes?: number;
  event: Omit<HostAppFailureEvent, 'sequence'>;
}): Promise<HostAppFailureEvent> {
  return failureJournal(input.stateRoot, input.maximumJournalBytes).append(input.event, {
    duplicateOf: (existing) => existing.eventId === input.event.eventId,
  });
}
