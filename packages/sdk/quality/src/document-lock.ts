import { renameSync, type Stats } from 'node:fs';
import { chown, mkdtemp, readdir, rename, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  type ExclusiveLock,
  ExclusiveLockError,
  withExclusiveLock,
} from 'stitchkit/files';
import { sleepAbortable } from '../../src/abortable-sleep.ts';
import { sha256Hex } from '../../src/canonical-json.ts';
import { mkdirExactMode } from '../../src/exact-mode-directory.ts';
import { ignoreMissing, isMissing, lstatOrNull } from '../../src/fs-presence.ts';
import { errnoCodeOf } from '../../src/os-errno.ts';

const WAIT_MS = 60_000;
const RETRY_MS = 20;
const EARLIER_WRITER_SLICE_MS = 250;
const STAGED_PREFIX = 'next-';

/**
 * The folder beside a document that exists while somebody writes it. Its name is the lock file of
 * DevKit 0.336 and earlier: a folder there makes such a writer wait, as its own file makes this one.
 */
function documentGate(real: string): string {
  return path.join(path.dirname(real), `.document-${sha256Hex(real)}.lock`);
}

/**
 * Everything a writer leaves on disk lies in this folder of the gate. Git passes over the name
 * `.git` at every depth and does not show a folder that holds nothing else, so neither a list of
 * changes nor `git add --all` meets a write in progress. The Git directory of the repository would
 * hide it too, but may lie on another volume, where the final rename is not atomic.
 */
function hiddenFolder(real: string): string {
  return path.join(documentGate(real), '.git');
}

/** A valid document basename must not become an invalid lock basename. */
export function documentLockPath(real: string): string {
  return path.join(hiddenFolder(real), 'lock');
}

/**
 * One level of the gate, open to whoever may write in the folder of the document: root leaves it
 * to the owner of that folder, so a writer root ran does not shut the owner out.
 */
async function makeLevel(directory: string, folder: string): Promise<void> {
  const like = await stat(folder);
  try {
    await mkdirExactMode(directory, { mode: like.mode & 0o777, recursive: false });
  } catch (error) {
    if (errnoCodeOf(error) === 'EEXIST') return;
    throw error;
  }
  await keepOwner(directory, like);
}

/** A document root rewrites stays with its owner; any other account can only write as itself. */
export async function keepOwner(
  file: string,
  owner: Pick<Stats, 'uid' | 'gid'>,
): Promise<void> {
  if (process.getuid?.() === 0) await chown(file, owner.uid, owner.gid);
}

/** Takes the gate away when nobody else is in it: a folder that holds a file is not removed. */
async function removeEmptyGate(real: string): Promise<void> {
  for (const directory of [hiddenFolder(real), documentGate(real)]) {
    try {
      await rmdir(directory);
    } catch {
      // tolerates: another writer is inside, or has removed it; the last one out takes it away.
      return;
    }
  }
}

/** What a writer killed before its rename left: only the holder of the lock writes these. */
async function removeAbandonedContent(real: string): Promise<void> {
  const hidden = hiddenFolder(real);
  for (const name of await readdir(hidden)) {
    if (name.startsWith(STAGED_PREFIX))
      await rm(path.join(hidden, name), { recursive: true, force: true });
  }
}

/**
 * Makes the gate, or answers false when another writer came, went and took it away before it had its
 * mode. A folder that is not there is refused at once: waiting would not bring it back.
 */
async function makeGate(gate: string, folder: string): Promise<boolean> {
  try {
    await makeLevel(gate, folder);
    return true;
  } catch (error) {
    if (!isMissing(error)) throw error;
    await stat(folder);
    return false;
  }
}

/** The gate changed between two steps, or another account is making it: look again. */
function isGateInMotion(error: unknown): boolean {
  return (
    isMissing(error) || ['ENOTDIR', 'EACCES', 'EPERM'].includes(errnoCodeOf(error) ?? '')
  );
}

/**
 * All whole-document publishers use this lock, including inspected repair proposals. The family
 * lock owns recovery of a dead writer; age alone never grants access.
 */
export async function withDocumentLock<T>(
  real: string,
  action: (lock: ExclusiveLock) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const gate = documentGate(real);
  const deadline = performance.now() + WAIT_MS;
  const options = {
    label: `document write: ${real}`,
    ownerlessGraceMs: null,
    ...(signal === undefined ? {} : { signal }),
  };
  let entered = false;
  for (;;) {
    const remaining = Math.max(0, deadline - performance.now());
    if ((await lstatOrNull(gate))?.isFile()) {
      // A writer of 0.336 or earlier, alive or dead: its lock is waited for or reclaimed as its own.
      await withExclusiveLock(gate, () => undefined, {
        ...options,
        timeoutMs: Math.min(remaining, EARLIER_WRITER_SLICE_MS),
      }).catch((error: unknown) => {
        const waiting =
          error instanceof ExclusiveLockError && error.code === 'LOCK_TIMEOUT';
        if (!waiting || remaining <= EARLIER_WRITER_SLICE_MS) throw error;
      });
      continue;
    }
    if (!(await makeGate(gate, path.dirname(real)))) {
      await sleepAbortable(RETRY_MS, signal);
      continue;
    }
    try {
      await makeLevel(hiddenFolder(real), gate);
      return await withExclusiveLock(
        documentLockPath(real),
        async (lock) => {
          entered = true;
          await removeAbandonedContent(real);
          return action(lock);
        },
        { ...options, timeoutMs: remaining },
      );
    } catch (error) {
      if (entered || remaining === 0 || !isGateInMotion(error)) throw error;
      await sleepAbortable(RETRY_MS, signal);
    } finally {
      await removeEmptyGate(real);
    }
  }
}

/**
 * Gives the document new bytes in one rename. `write` makes the whole file at the path it is given,
 * on the volume of the document and unseen by Git, and has the last word before the rename. Called
 * under the lock; a refusal leaves the document as it was and nothing beside it.
 *
 * With `to` the document also moves there. The two renames are one step for everything but a killed
 * process or a lost machine, and even then there is one file: the new text under the old path.
 */
export async function publishDocument(
  real: string,
  before: Pick<Stats, 'uid' | 'gid'>,
  write: (staged: string) => Promise<void>,
  to?: string,
): Promise<void> {
  const folder = await mkdtemp(path.join(hiddenFolder(real), STAGED_PREFIX));
  try {
    const staged = path.join(folder, 'content');
    await write(staged);
    await keepOwner(staged, before);
    if (to === undefined) {
      await rename(staged, real);
    } else {
      renameSync(staged, real);
      renameSync(real, to);
    }
  } finally {
    await rm(folder, { recursive: true, force: true }).catch(ignoreMissing(folder));
  }
}
