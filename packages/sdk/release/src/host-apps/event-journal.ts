import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { anchoredChild, heldDirectoryIs } from '../../../src/anchored-path.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import {
  type HostAppsEvent,
  HostAppsEventSchema,
  HostAppsPendingRestartsSchema,
} from './contract-events.ts';

/** The operator's append-only restart journal and the set of restarts still in flight. */
export function createHostAppsEventJournal(config: {
  eventsFile: string;
  pendingRestartsFile: string;
  now: () => Date;
}) {
  const { eventsFile, pendingRestartsFile, now } = config;

  async function openEventsDirectory(create: boolean) {
    const eventsDirectory = path.dirname(eventsFile);
    if (create) await mkdirExactMode(eventsDirectory, { mode: 0o750, recursive: true });
    const directory = await open(
      eventsDirectory,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      if (!(await heldDirectoryIs(directory, eventsDirectory))) {
        throw new Error('Operator event journal directory must not contain symlinks');
      }
      return directory;
    } catch (error) {
      await directory.close();
      throw error;
    }
  }

  /**
   * The operator stopped waiting. Whatever the manager did with the request stays
   * unknown, and the record says exactly that: the event is the same on every
   * path that cancels, whatever step it cancelled at.
   */
  async function appendCancelledEvent(
    eventBase: Omit<HostAppsEvent, 'at' | 'phase' | 'outcome'>,
  ): Promise<void> {
    await appendEvent({
      ...eventBase,
      at: now().toISOString(),
      phase: 'cancelled',
      outcome: 'operation-cancelled-effect-unknown',
    });
  }

  async function appendEvent(event: unknown): Promise<void> {
    const value = HostAppsEventSchema.parse(event);
    const directory = await openEventsDirectory(true);
    try {
      const handle = await open(
        anchoredChild(path.dirname(eventsFile), directory.fd, path.basename(eventsFile)),
        constants.O_APPEND |
          constants.O_CREAT |
          constants.O_WRONLY |
          constants.O_NOFOLLOW,
        0o640,
      );
      try {
        /* Checked again after the open: without `/proc` the child was opened by its path. */
        if (!(await heldDirectoryIs(directory, path.dirname(eventsFile))))
          throw new Error('Operator event journal directory must not contain symlinks');
        await handle.write(`${JSON.stringify(value)}\n`);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await directory.sync();
    } finally {
      await directory.close();
    }
  }

  async function readPendingRestartIntents(): Promise<string[]> {
    const bytes = await readFile(pendingRestartsFile, 'utf8').catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (bytes === null) return [];
    return HostAppsPendingRestartsSchema.parse(JSON.parse(bytes)).invocationIds;
  }

  async function writePendingRestartIntents(invocationIds: string[]) {
    const value = HostAppsPendingRestartsSchema.parse({
      schema: 'host-apps-pending-restarts/v1',
      invocationIds: [...invocationIds].sort(),
    });
    await mkdirExactMode(path.dirname(pendingRestartsFile), {
      mode: 0o750,
      recursive: true,
    });
    await writeFileAtomic(pendingRestartsFile, `${JSON.stringify(value, null, 2)}\n`, {
      mode: 0o640,
      durability: 'directory',
    });
  }

  async function updatePendingRestart(invocationId: string, pending: boolean) {
    const current = new Set(await readPendingRestartIntents());
    if (pending) current.add(invocationId);
    else current.delete(invocationId);
    await writePendingRestartIntents([...current]);
  }

  /** The newest journal records (at most `limit`), or `null` when no journal exists; `corrupt` names an unreadable record. */
  async function readRecentEvents(
    limit: number,
  ): Promise<{ events: HostAppsEvent[]; corrupt: boolean } | null> {
    const directory = await openEventsDirectory(false).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (!directory) return null;
    const handle = await open(
      anchoredChild(path.dirname(eventsFile), directory.fd, path.basename(eventsFile)),
      constants.O_RDONLY | constants.O_NOFOLLOW,
    ).catch(async (error: unknown) => {
      await directory.close();
      if (isMissing(error)) return null;
      throw error;
    });
    if (!handle) return null;
    let bytes: string;
    let truncatedHead = false;
    try {
      /* Checked again after the open: without `/proc` the child was opened by its path. */
      if (!(await heldDirectoryIs(directory, path.dirname(eventsFile))))
        throw new Error('Operator event journal directory must not contain symlinks');
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error('Operator event journal is not a regular file');
      const length = Math.min(stat.size, 1_048_576);
      const position = stat.size - length;
      truncatedHead = position > 0;
      const buffer = Buffer.alloc(length);
      await handle.read(buffer, 0, length, position);
      bytes = buffer.toString('utf8');
    } finally {
      await handle.close();
      await directory.close();
    }
    const records = bytes.split('\n');
    if (truncatedHead) records.shift();
    if (!bytes.endsWith('\n')) records.pop();
    let corrupt = false;
    const events = records
      .filter(Boolean)
      .slice(-Math.min(Math.max(limit, 1), 10_000))
      .flatMap((line) => {
        try {
          return [HostAppsEventSchema.parse(JSON.parse(line))];
        } catch {
          corrupt = true;
          return [];
        }
      });
    return { events, corrupt };
  }

  return {
    appendEvent,
    readRecentEvents,
    appendCancelledEvent,
    readPendingRestartIntents,
    writePendingRestartIntents,
    updatePendingRestart,
  };
}
