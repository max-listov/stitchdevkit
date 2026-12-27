import { randomUUID } from 'node:crypto';
import { lstat, readdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from '../../../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../../../src/exact-mode-directory.ts';
import { isMissing, readdirOrEmpty } from '../../../../../src/fs-presence.ts';
import { ReleaseGcRemovalError } from '../../gc-control.ts';
import type { ReleaseLayout } from '../../layout.ts';
import type { CleanupRun, DeferredDelete } from './run.ts';

/**
 * Moves `input.target` into the GC trash and queues it for deletion after the lock.
 *
 * Removing a large tree inside the registry lock would hold release admission for as long as
 * the deletion takes. A rename is one namespace transition: the path is absent at once, and
 * the bytes are drained later by `drainQuarantine`. The trash name carries the artifact id
 * and a fresh UUID, so two removals never collide.
 */
export async function quarantineTarget(
  run: CleanupRun,
  input: DeferredDelete,
): Promise<string> {
  await run.assertContinue();
  await mkdirExactMode(run.layout.gcTrashRoot, { mode: 0o750, recursive: true });
  const safeId = input.artifactId.replace(/[^a-zA-Z0-9._-]/gu, '_').slice(0, 96);
  const quarantined = path.join(
    run.layout.gcTrashRoot,
    `${safeId}.${randomUUID()}.removing`,
  );
  await rename(input.target, quarantined);
  run.deferredDeletes.push({ ...input, target: quarantined });
  return quarantined;
}

/** Puts a quarantined tree back and forgets it was queued, when the step after the rename failed. */
export async function restoreQuarantined(
  run: CleanupRun,
  quarantined: string,
  target: string,
): Promise<void> {
  await rename(quarantined, target);
  const index = run.deferredDeletes.findIndex((entry) => entry.target === quarantined);
  if (index >= 0) run.deferredDeletes.splice(index, 1);
}

/** What an earlier pass quarantined and never finished deleting. */
export async function readLeftoverQuarantine(
  layout: ReleaseLayout,
): Promise<DeferredDelete[]> {
  const leftovers: DeferredDelete[] = [];
  for (const name of await readdirOrEmpty(layout.gcTrashRoot)) {
    if (!name.endsWith('.removing') && !name.endsWith('.draining')) continue;
    leftovers.push({
      target: path.join(layout.gcTrashRoot, name),
      artifactId: `quarantine:${name.split('.')[0]}`,
      expectedIdentity: canonicalDigest({ quarantine: name }),
    });
  }
  return leftovers;
}

/** The kind, size and mode that describe a path to the failure record of its removal. */
async function observedIdentity(target: string): Promise<string | null> {
  // tolerates: a path that cannot be inspected; the failure record of its removal carries no identity for it.
  const observed = await lstat(target).catch(() => null);
  if (!observed) return null;
  return canonicalDigest({
    kind: observed.isDirectory()
      ? 'directory'
      : observed.isFile()
        ? 'file'
        : observed.isSymbolicLink()
          ? 'symlink'
          : 'other',
    size: observed.size,
    mode: observed.mode & 0o7777,
  });
}

/** How many paths a tree still holds, or `null` when a concurrent removal moved it under the walk. */
async function treeEntries(target: string): Promise<number | null> {
  try {
    return (await readdir(target, { recursive: true })).length;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/**
 * Removes a claimed tree that another drainer may still be emptying. Both then delete one tree,
 * and a removal that meets the other's progress returns with part of the tree left; that is not a
 * failure while each pass leaves less. A pass that removes nothing and reports nothing is a tree
 * that cannot be removed, and fails; a path that cannot be removed fails with its own error.
 */
async function removeClaimedTree(claimed: string): Promise<void> {
  let left: number | null = null;
  for (;;) {
    await rm(claimed, { recursive: true, force: true });
    if ((await observedIdentity(claimed)) === null) return;
    const now = await treeEntries(claimed);
    if (now !== null && left !== null && now >= left)
      throw new Error('the entry is still present after removal');
    left = now ?? left;
  }
}

/**
 * Takes a trash entry for this drainer alone. A scheduled cleanup after a failed release and an
 * operator's `deploy gc` drain the same trash without a shared lock, so each entry is renamed to
 * a name only this drainer knows before it is deleted. A rename that finds nothing means another
 * drainer took the entry first; it is theirs to finish.
 */
async function claimTrashEntry(target: string): Promise<string | null> {
  const base = target.replace(/(\.[0-9a-f-]{36})*\.(removing|draining)$/u, '');
  const claimed = `${base}.${randomUUID()}.draining`;
  try {
    await rename(target, claimed);
    return claimed;
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Deletes everything that was quarantined; the first path that cannot be deleted fails with its evidence. */
export async function drainQuarantine(
  deferredDeletes: readonly DeferredDelete[],
): Promise<void> {
  for (const entry of deferredDeletes) {
    let claimed: string | null = null;
    try {
      claimed = await claimTrashEntry(entry.target);
      if (claimed === null) continue;
      /* A later pass may take over a `.draining` entry whose drainer is still deleting it. */
      await removeClaimedTree(claimed);
    } catch (error) {
      throw new ReleaseGcRemovalError({
        operation: 'drain-quarantine',
        artifactId: entry.artifactId,
        expectedIdentity: entry.expectedIdentity,
        /* Describes the target for the failure record; the removal's own error is the cause. */
        observedIdentity: await observedIdentity(claimed ?? entry.target),
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
