import { lstat, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from '../../../../../src/canonical-json.ts';
import {
  type RetentionArtifact,
  retentionInventoryMode,
} from '../../../release/capacity-retention-contract.ts';
import { createReleaseLayout, getActiveReleaseSha, pathExists } from '../../layout.ts';
import { readReleaseIdentity } from '../../metadata.ts';
import { measureReleaseTreeFootprint } from '../../release-tree-footprint.ts';
import type { CleanupRun } from './run.ts';

async function treeBytes(
  root: string,
  assertContinue?: () => Promise<void>,
): Promise<number> {
  return (await measureReleaseTreeFootprint(root, 'strict', { assertContinue })).bytes;
}

/** A release root that still exists must still be the directory the inventory measured. */
async function revalidateRelease(
  run: CleanupRun,
  sha: string,
): Promise<RetentionArtifact | null> {
  const target = path.join(run.layout.releasesRoot, sha);
  const original = run.retentionArtifacts.find((artifact) => artifact.artifactId === sha);
  if (!original) return null;
  // tolerates: a release root that cannot be resolved; it is not revalidated and so not removed.
  if ((await realpath(target).catch(() => null)) !== path.resolve(target)) return null;
  if (retentionInventoryMode(original.pins) === 'live-pinned') {
    // tolerates: an identity that cannot be read; the release is not revalidated and so not removed.
    const identity = await readReleaseIdentity(
      createReleaseLayout({ ...run.options, sha }),
    ).catch(() => null);
    if (!identity || identity.sha !== sha) return null;
  }
  return original;
}

/** An owned cache child, evidence file or temporary link measured again: its bytes and identity as they are now. */
async function revalidateOwnedChild(
  run: CleanupRun,
  original: RetentionArtifact,
): Promise<RetentionArtifact | null | 'gone'> {
  const owned = run.retentionTargets.get(original.artifactId);
  if (!owned || !(await pathExists(owned.target))) return 'gone';
  if (path.dirname(owned.target) !== owned.root) return null;
  const metadata = await lstat(owned.target);
  if (metadata.isSymbolicLink() && !owned.allowSymlink) return null;
  const currentIdentity = metadata.isSymbolicLink()
    ? canonicalDigest({
        temporaryLink: owned.target,
        linkTarget: await readlink(owned.target),
      })
    : owned.identity;
  const bytes = metadata.isDirectory()
    ? await treeBytes(owned.target, run.assertContinue)
    : metadata.size;
  return {
    ...original,
    bytes,
    createdAt: metadata.mtime.toISOString(),
    digest: canonicalDigest({ identity: currentIdentity, bytes }),
  };
}

/**
 * The artifacts as they are right now, for the executor to compare against the plan.
 *
 * The inventory was measured before the plan was persisted and possibly resumed. An empty
 * answer means the world changed under the plan (another release became active, a root was
 * replaced, an owned child became a symlink or left its root) and the executor refuses the
 * whole plan as stale rather than removing anything on old evidence. Ambiguous artifacts are
 * never removed, so they pass through unchanged.
 */
export async function currentRetentionArtifacts(
  run: CleanupRun,
): Promise<RetentionArtifact[]> {
  if ((await getActiveReleaseSha(run.layout)) !== run.activeSha) return [];
  const current: RetentionArtifact[] = run.retentionArtifacts.filter(
    (artifact) => artifact.owner === 'ambiguous',
  );
  for (const release of run.releases) {
    if (!(await pathExists(path.join(run.layout.releasesRoot, release.sha)))) continue;
    const revalidated = await revalidateRelease(run, release.sha);
    if (!revalidated) return [];
    current.push(revalidated);
  }
  for (const original of run.retentionArtifacts) {
    if (original.class === 'release' || original.class === 'worktree') continue;
    const revalidated = await revalidateOwnedChild(run, original);
    if (revalidated === 'gone') continue;
    if (!revalidated) return [];
    current.push(revalidated);
  }
  return current;
}
