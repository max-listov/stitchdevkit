import { stat } from 'node:fs/promises';
import { isMissing } from '../../../src/fs-presence.ts';
import { createPathWatch } from '../../../src/path-watch.ts';
import type { RunChangesPage } from '../../../src/run-change-contract.ts';
import { readRunChanges, runChangesDirectory } from '../../../src/run-changes.ts';
import type { RunProgressVisibility } from '../../../src/run-progress-contract.ts';
import { settleKilledRuns } from '../../../src/run-record.ts';
import { resolveNodeQueueState } from '../node/run-policy.ts';
import { nodeRunProgressRoot } from './run-history.ts';
import { settleRunNumbers } from './run-number.ts';

const PAGE = 500;
/** A killed run tells nobody, so while one lives the kernel is asked whether it still does. */
const LOOK_AT_RUNS_MS = 1_000;
/** Of the runs of an earlier DevKit only the process can be asked, which starts a `ps` on macOS. */
const LOOKS_AT_LEASES_ALONE = 15;

/** The place in the journal of a node to go on from, and which node it is. */
export interface NodeRunChangesInput {
  /** The `cursor` of the page before; without one, the end of the journal now. */
  after?: string | null;
  /** The most changes of one page, 500 unless named. */
  limit?: number;
  profileFile?: string;
}

interface JournalOfNode {
  readonly root: string;
  /** Where the line of the node lies; `null` on a machine without one. */
  readonly stateRoot: string | null;
}

async function journalOfNode(profileFile?: string): Promise<JournalOfNode> {
  const queue = await resolveNodeQueueState(profileFile);
  return {
    root: await nodeRunProgressRoot(profileFile),
    stateRoot: queue?.stateRoot ?? null,
  };
}

const NOT_MINE = new Set(['EACCES', 'EPERM', 'EROFS']);

/** Whoever may write the runs of this folder: its group, or its account alone. */
async function visibilityOf(root: string): Promise<RunProgressVisibility | null> {
  try {
    return ((await stat(root)).mode & 0o070) === 0 ? 'private' : 'group';
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Tell of the runs that were killed, and answer how many go on, wait or have a place. */
async function settle(
  { root, stateRoot }: JournalOfNode,
  asked: 'every' | 'leased',
): Promise<number> {
  try {
    const visibility = await visibilityOf(root);
    const open =
      visibility === null ? 0 : await settleKilledRuns(root, visibility, asked);
    return open + (stateRoot === null ? 0 : await settleRunNumbers(stateRoot));
  } catch (error) {
    // tolerates: a reader that may not write here; the next run of the node tells of the killed ones.
    if (error instanceof Error && 'code' in error && NOT_MINE.has(String(error.code)))
      return 0;
    throw error;
  }
}

/**
 * What happened to the runs of this node after a place in its journal: which stood in the line, began, ended
 * and how, or left the line without beginning. The history is not read for it.
 *
 * Without `after` the page is empty and its `cursor` is the end of the journal: take it first, read the queue
 * and the progress next, and nothing falls between the two. The journal goes back 30 days; a cursor from
 * before that is answered `expired`, and the history has what it missed. A journal that cannot be read is
 * thrown and is not a node where nothing happens.
 */
export async function readNodeRunChanges(
  input: NodeRunChangesInput = {},
): Promise<RunChangesPage> {
  const journal = await journalOfNode(input.profileFile);
  await settle(journal, 'every');
  return readRunChanges(journal.root, {
    after: input.after ?? null,
    limit: input.limit ?? PAGE,
  });
}

/**
 * The same pages as they come, until `signal`. The first one comes at once, also when it is empty, so that its
 * `cursor` can be kept; every later one has changes or is `expired`. A run that ends itself is told at the
 * moment it is written down, a killed one within about a second. A program that keeps the last `cursor` gets
 * what happened while it was off.
 */
export async function* followNodeRunChanges(
  input: NodeRunChangesInput & { signal: AbortSignal },
): AsyncGenerator<RunChangesPage, void, undefined> {
  const { signal } = input;
  const limit = input.limit ?? PAGE;
  const journal = await journalOfNode(input.profileFile);
  let wake: () => void = () => {};
  let hasChanged = false;
  const changed = () => {
    hasChanged = true;
    wake();
  };
  const watched = [{ path: runChangesDirectory(journal.root), directory: true as const }];
  const watchAgain = () => {
    const watch = createPathWatch(changed);
    let isBroken = false;
    /* What came while nobody watched is read by the pass this starts. */
    void watch.failed.then(() => {
      isBroken = true;
      changed();
    });
    return { ...watch, isBroken: () => isBroken };
  };
  let watch = watchAgain();
  signal.addEventListener('abort', changed);
  let cursor = input.after ?? null;
  let isFirst = true;
  try {
    for (let look = 0; !signal.aborted; look += 1) {
      if (watch.isBroken()) {
        watch.close();
        watch = watchAgain();
      }
      hasChanged = false;
      // tolerates: a machine with no watch left to give; the journal is looked at each second then.
      const isTold = await watch.update(watched).then(
        () => true,
        () => false,
      );
      const living = await settle(
        journal,
        look % LOOKS_AT_LEASES_ALONE === 0 ? 'every' : 'leased',
      );
      const page = await readRunChanges(journal.root, { after: cursor, limit });
      cursor = page.cursor;
      if (isFirst || page.status === 'expired' || page.changes.length > 0) yield page;
      isFirst = false;
      if (page.status === 'ok' && page.more) continue;
      if (hasChanged || signal.aborted) continue;
      await new Promise<void>((resolve) => {
        const timer =
          living > 0 || !isTold ? setTimeout(resolve, LOOK_AT_RUNS_MS) : undefined;
        wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  } finally {
    signal.removeEventListener('abort', changed);
    watch.close();
  }
}
