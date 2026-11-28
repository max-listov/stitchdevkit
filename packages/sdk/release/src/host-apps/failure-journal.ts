import { constants } from 'node:fs';
import { open, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from '../../../src/fs-presence.ts';
import { canonicalDigest, mkdirExactMode, orNullWhenAbsent } from '../../../src/index.ts';
import { syncDirectory } from '../../../src/sync-directory.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import {
  type HostAppFailureEvent,
  HostAppFailureEventSchema,
} from './contract-events.ts';

const DEFAULT_JOURNAL_BYTES = 4 * 1_048_576;

export const MAX_SLICE_BYTES = 1_048_576;

export const MAX_SLICE_ITEMS = 1_000;

export function digest(value: unknown): string {
  return canonicalDigest(value);
}

function journalFiles(stateRoot: string): [string, string] {
  const directory = path.join(stateRoot, 'failure-events');
  return [path.join(directory, 'previous.jsonl'), path.join(directory, 'current.jsonl')];
}

export async function readJournal(
  stateRoot: string,
): Promise<
  | { status: 'ok'; events: HostAppFailureEvent[] }
  | { status: 'corrupt' }
  | { status: 'unavailable' }
> {
  const events: HostAppFailureEvent[] = [];
  try {
    for (const file of journalFiles(stateRoot)) {
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW).catch(
        (error: unknown) => {
          if (isMissing(error)) {
            return null;
          }
          throw error;
        },
      );
      if (!handle) continue;
      try {
        const stat = await handle.stat();
        if (!stat.isFile() || stat.size > DEFAULT_JOURNAL_BYTES + MAX_SLICE_BYTES) {
          return { status: 'unavailable' };
        }
        const bytes = await handle.readFile('utf8');
        if (bytes && !bytes.endsWith('\n')) return { status: 'corrupt' };
        for (const line of bytes.split('\n').filter(Boolean)) {
          let decoded: unknown;
          try {
            decoded = JSON.parse(line);
          } catch {
            return { status: 'corrupt' };
          }
          const parsed = HostAppFailureEventSchema.safeParse(decoded);
          if (!parsed.success) return { status: 'corrupt' };
          events.push(parsed.data);
        }
      } finally {
        await handle.close();
      }
    }
  } catch {
    return { status: 'unavailable' };
  }
  events.sort((left, right) => left.sequence - right.sequence);
  if (
    events.some((event, index) => {
      const previous = events[index - 1];
      return previous !== undefined && event.sequence <= previous.sequence;
    })
  ) {
    return { status: 'corrupt' };
  }
  return { status: 'ok', events };
}

export async function appendFailureEvent(input: {
  stateRoot: string;
  maximumJournalBytes?: number;
  event: Omit<HostAppFailureEvent, 'sequence'>;
}): Promise<HostAppFailureEvent> {
  const [previous, current] = journalFiles(input.stateRoot);
  await mkdirExactMode(path.dirname(current), { mode: 0o750, recursive: true });
  return withKernelFileLock(`${current}.lock`, async () => {
    const journal = await readJournal(input.stateRoot);
    if (journal.status !== 'ok') throw new Error('Host app failure journal unavailable');
    const duplicate = journal.events.find(
      (event) => event.eventId === input.event.eventId,
    );
    if (duplicate) return duplicate;
    const sequence = (journal.events.at(-1)?.sequence ?? 0) + 1;
    const event = HostAppFailureEventSchema.parse({ ...input.event, sequence });
    const line = `${JSON.stringify(event)}\n`;
    const currentSize =
      (await orNullWhenAbsent(async () => {
        const handle = await open(current, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          return (await handle.stat()).size;
        } finally {
          await handle.close();
        }
      })) ?? 0;
    if (
      currentSize > 0 &&
      currentSize + Buffer.byteLength(line) >
        (input.maximumJournalBytes ?? DEFAULT_JOURNAL_BYTES)
    ) {
      await rm(previous, { force: true });
      await rename(current, previous);
    }
    const handle = await open(
      current,
      constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW,
      0o640,
    );
    try {
      await handle.write(line);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await syncDirectory(path.dirname(current));
    return event;
  });
}
