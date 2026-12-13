import path from 'node:path';
import { canonicalDigest } from '../../../src/index.ts';
import { sequencedJournal } from '../system/sequenced-journal.ts';
import {
  type HostAppFailureEvent,
  HostAppFailureEventSchema,
} from './contract-events.ts';

export const MAX_SLICE_BYTES = 1_048_576;

export const MAX_SLICE_ITEMS = 1_000;

export function digest(value: unknown): string {
  return canonicalDigest(value);
}

function failureJournal(stateRoot: string, maximumJournalBytes?: number) {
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
  | { status: 'corrupt' }
  | { status: 'unavailable' }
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
