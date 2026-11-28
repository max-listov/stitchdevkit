import { readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { ignoreMissing, orNullWhenAbsent, readDirentsOrEmpty } from 'stitchdevkit';

/**
 * The scratch a finished transaction has no further use for.
 *
 * `workspace` is a full local clone of the repository at the candidate. Nothing
 * reads it after a verdict exists: the journal, the state, the gate logs and the
 * receipt are the record, and they live elsewhere in the transaction root.
 *
 * `gate-home` is the HOME the unprivileged gate run executes under, and it is
 * almost entirely Bun's install cache — 241 MB per release, measured. It was
 * left behind when the clone started being reclaimed, so the growth continued at
 * a slower rate and looked solved: sixty-three of them reached 7.2 GB on a disk
 * that then stood at 100% with 1.1 GB free. The same shape as the clone, missed
 * because only one of the two was named.
 *
 * `origin-verification`, `mirror-staging` and `mirror-downloads` are the third
 * shape, and they hid behind the first two: sweeping the clone and the cache
 * made the state root stop growing visibly, while every release still left
 * behind three more copies of the same seven files. Each is a read-back taken to
 * prove one step — that the signed origin holds what the receipt names, that
 * what was uploaded is what was packed, that what GitHub serves is what was
 * uploaded. The proof is the digest comparison, and it is recorded; the bytes
 * compared are content-addressed in the origin. Keeping a fourth copy of them
 * proves nothing the receipt does not already state.
 *
 * Measured on this project's own state root: 176 verified transactions holding
 * 1.06 GB across those copies, against 83 MB of clone and cache that the
 * existing sweep had already brought down. The part that was named shrank; the
 * part that was not became the growth.
 */
const VERIFICATION_COPIES = [
  'workspace',
  'gate-home',
  'origin-verification',
  'mirror-staging',
  'mirror-downloads',
];

/**
 * Initial packed bytes are conservatively retained until the mirror verdict.
 *
 * Mirror attempts now materialize the exact suite from the signed origin, so
 * retries remain possible after these bytes are reclaimed. A transaction that
 * never mirrored still keeps its initial assets,
 * which is the conservative side of a question the record cannot answer — the
 * state names no mirror stage, so "never will" and "not yet" look identical
 * from inside the directory.
 */
const MIRRORED_ASSETS = 'assets';

/**
 * A finished transaction keeps its evidence and gives back its scratch.
 *
 * Twenty-two abandoned clones once reached 5.2 GB on a machine with eight free,
 * and the cost was not the space but where it landed — two releases in one day
 * were refused at `gates-running` with `ENOSPC`, surfaced as seven or fourteen
 * failing tests that had nothing to do with the change being released, which is
 * the most expensive way to learn that a disk is full.
 *
 * Swept before a transaction starts as well as after one ends, so the run that
 * pays for the sweep is the run that needs the space, and a machine whose last
 * transaction died without reaching terminal still gets its disk back.
 *
 * Reclaimability is decided from the record and then applied to whichever
 * directories are still there. Deciding it from the presence of one of them —
 * which is what the first version did, skipping any transaction whose clone was
 * already gone — makes a directory reclaimed once the reason nothing else ever
 * gets reclaimed.
 */
export async function reclaimFinishedScratch(profile: {
  stateRoot: string;
  version: string;
  /**
   * Whether this owner mirrors at all, which decides one thing the transaction
   * record cannot: an owner that never mirrors has no transaction waiting to be
   * mirrored, so its packed assets have no reader left the moment it finishes.
   * Optional, and absent reads as "mirroring may still happen" — the side that
   * keeps bytes rather than the side that removes them.
   */
  mirror?: { enabled: boolean };
}): Promise<string[]> {
  const root = profile.stateRoot;
  const current = profile.version;
  const entries = await readDirentsOrEmpty(root);
  const reclaimed: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === current) continue;
    const attemptRoot = path.join(root, entry.name);
    if (!(await finished(attemptRoot))) continue;
    const classes = [...VERIFICATION_COPIES];
    if (await mirrorSettled(attemptRoot, profile.mirror?.enabled ?? true)) {
      classes.push(MIRRORED_ASSETS);
    }
    for (const scratch of classes) {
      const target = path.join(attemptRoot, scratch);
      if (!(await orNullWhenAbsent(() => stat(target)))) continue;
      await rm(target, { recursive: true, force: true }).catch(ignoreMissing(target));
      reclaimed.push(target);
    }
  }
  return reclaimed.sort();
}

/**
 * Whether the mirror step still has a claim on this transaction's assets.
 *
 * An owner that does not mirror has none by construction, and neither does an
 * archived attempt: abandoning is refused once anything was published, so an
 * archive is an attempt that never produced a version for anyone to upload.
 * An owner that does mirror leaves `mirror.json` behind when the step
 * completes, and that file is the only evidence in the directory that the
 * upload happened — the transaction state itself stops at `release-verified`
 * and never mentions a mirror.
 */
async function mirrorSettled(
  attemptRoot: string,
  mirrorEnabled: boolean,
): Promise<boolean> {
  if (!mirrorEnabled) return true;
  if (path.basename(attemptRoot).startsWith('abandoned-')) return true;
  return (
    (await orNullWhenAbsent(() => stat(path.join(attemptRoot, 'mirror.json')))) !== null
  );
}

/**
 * Whether a transaction reached an end, by its own record.
 *
 * One still running owns its scratch, and a transaction whose state cannot be
 * read is left alone rather than guessed about. An archived attempt is finished
 * by construction — that is what archiving it meant — so its scratch goes even
 * though it never reached a verdict. What is kept either way is the evidence:
 * the journal, the gate logs and the state that say why it stopped. The clone
 * itself is one `git clone` away from being reproduced at a SHA the record
 * already names, and the cache is a cache.
 */
async function finished(attemptRoot: string): Promise<boolean> {
  if (path.basename(attemptRoot).startsWith('abandoned-')) return true;
  // tolerates: a state that cannot be read is not finished; the sweep leaves that transaction's scratch alone.
  const raw = await readFile(path.join(attemptRoot, 'state.json'), 'utf8').catch(
    () => null,
  );
  if (raw === null) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !('state' in parsed)) return false;
    return Reflect.get(parsed, 'state') === 'release-verified';
  } catch {
    // tolerates: a state that is not JSON is not finished; the sweep leaves that transaction's scratch alone.
    return false;
  }
}
