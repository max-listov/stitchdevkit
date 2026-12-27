import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from '../../../../../src/canonical-json.ts';
import { isMissing } from '../../../../../src/fs-presence.ts';
import type { RetentionArtifact } from '../../../release/capacity-retention-contract.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../../command.ts';
import {
  assertDirectReleasePath,
  createReleaseLayout,
  pathExists,
} from '../../layout.ts';
import { neverServed } from './pins.ts';
import { quarantineTarget } from './quarantine.ts';
import { removeRegisteredWorktree } from './registered-worktree.ts';
import type { CleanupRun, ReleaseRoot } from './run.ts';

type Removal = 'removed' | 'absent' | 'stale';

function countRemoved(run: CleanupRun, artifact: RetentionArtifact): void {
  run.removedByClass.set(
    artifact.class,
    (run.removedByClass.get(artifact.class) ?? 0) + 1,
  );
}

/** A cache child, evidence file or temporary link: removed only while it is still a direct child of its fixed owner root. */
async function removeOwnedChild(
  run: CleanupRun,
  artifact: RetentionArtifact,
): Promise<Removal> {
  const owned = run.retentionTargets.get(artifact.artifactId);
  if (!owned) throw new Error('Retention plan selected an unknown artifact');
  if (path.dirname(owned.target) !== owned.root)
    throw new Error('Retention artifact escaped its fixed owner root');
  const metadata = await lstat(owned.target).catch((error: NodeJS.ErrnoException) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!metadata) return 'absent';
  if (metadata.isSymbolicLink() && !owned.allowSymlink)
    throw new Error('Retention artifact became a symlink');
  await quarantineTarget(run, {
    target: owned.target,
    artifactId: artifact.artifactId,
    expectedIdentity: artifact.digest,
  });
  countRemoved(run, artifact);
  return 'removed';
}

/**
 * A sealed release directory that Git does not register.
 *
 * It is removed only when ownership is proven from two independent facts: its `.git` marker
 * points into this repository's worktree administration, and Git knows the commit. Otherwise
 * the refusal is recorded and thrown, and the directory stays.
 */
async function removeOrphanedSealed(
  run: CleanupRun,
  release: ReleaseRoot,
  target: string,
  artifact: RetentionArtifact,
): Promise<void> {
  // tolerates: a git marker that cannot be read; ownership is then unproven and the removal is refused.
  const gitMarker = await readFile(path.join(target, '.git'), 'utf8').catch(() => '');
  const prefix = 'gitdir: ';
  const gitDirectory = gitMarker.startsWith(prefix)
    ? path.resolve(target, gitMarker.slice(prefix.length).trim())
    : null;
  const managedWorktreesRoot = path.join(
    path.resolve(run.layout.repositoryRoot),
    'worktrees',
  );
  const commit = await runStageCommand({
    command: 'git',
    args: ['cat-file', '-e', `${release.sha}^{commit}`],
    cwd: run.layout.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (
    !gitDirectory ||
    path.dirname(gitDirectory) !== managedWorktreesRoot ||
    commit.exitCode !== 0
  ) {
    run.candidates.push({
      sha: release.sha,
      classification: 'unknown',
      strategy: 'none',
      outcome: 'refused',
      reason: 'orphan ownership cannot be proven from Git marker and commit identity',
    });
    throw new Error(`Orphaned release ownership is unproven: ${target}`);
  }
  await quarantineTarget(run, {
    target,
    artifactId: artifact.artifactId,
    expectedIdentity: artifact.digest,
  });
  run.candidates.push({
    sha: release.sha,
    classification: 'orphaned-sealed',
    strategy: 'filesystem-remove',
    outcome: 'removed',
    reason: 'sealed direct-child release is absent from Git registry',
  });
}

/**
 * Removes one release root the capacity plan selected.
 *
 * The inventory was measured once during planning. Re-reading every byte here would make the
 * mutation phase as expensive as planning and keep release admission behind the registry lock
 * for the full second traversal. Revalidation uses the immutable release identity, exact Git
 * worktree state and the engine-owned path allowlist, and the namespace transition is then one
 * rename: a changed tracked or foreign byte is refused, while unchanged multi-gigabyte output
 * is never rehashed.
 */
async function removeRelease(
  run: CleanupRun,
  release: ReleaseRoot,
  artifact: RetentionArtifact,
): Promise<Removal> {
  const target = path.join(run.layout.releasesRoot, release.sha);
  assertDirectReleasePath(run.layout, target);
  if (!(await pathExists(target))) {
    run.candidates.push({
      sha: release.sha,
      classification: 'absent',
      strategy: 'none',
      outcome: 'absent',
      reason: 'candidate was already removed',
    });
    return 'absent';
  }
  if ((await realpath(target)) !== path.resolve(target))
    throw new Error(`Release root realpath is ambiguous: ${target}`);
  if (!run.releaseInventories.has(release.sha)) return 'stale';
  const registered = run.worktrees.get(path.resolve(target));
  if (registered)
    await removeRegisteredWorktree(run, release, target, registered, artifact);
  else await removeOrphanedSealed(run, release, target, artifact);
  /* Runtime state is owned by the same exact release identity. */
  const { runtimeStateRoot } = createReleaseLayout({ ...run.options, sha: release.sha });
  if (await pathExists(runtimeStateRoot)) {
    await quarantineTarget(run, {
      target: runtimeStateRoot,
      artifactId: `runtime-state:${release.sha}`,
      expectedIdentity: canonicalDigest({ releaseSha: release.sha }),
    });
  }
  run.removedReleases += 1;
  if (neverServed(run.retentionMetadata.get(release.sha)))
    run.reclaimedUnservedReleases.push(release.sha);
  countRemoved(run, artifact);
  return 'removed';
}

/** The removal callback of the capacity executor: a release root or an owned child, by artifact id. */
export async function removeRetentionArtifact(
  run: CleanupRun,
  artifact: RetentionArtifact,
): Promise<Removal> {
  const release = run.releases.find((candidate) => candidate.sha === artifact.artifactId);
  return release
    ? removeRelease(run, release, artifact)
    : removeOwnedChild(run, artifact);
}
