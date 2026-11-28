import { rm } from 'node:fs/promises';
import { runStageCommand, STAGE_COMMAND_CEILING_MS } from '../engine/command.ts';
import {
  createReleaseLayout,
  getActiveReleaseSha,
  pathExists,
} from '../engine/layout.ts';
import {
  activationIsSettled,
  candidateIsBound,
  readReleaseMetadata,
  readReleaseRetentionMetadata,
} from '../engine/metadata.ts';
import type { ReleaseOptions } from '../engine/options-schema.ts';
import { retractUnverifiedProductTarget } from '../product/product-release-registry.ts';

type CandidateDiscardResult =
  | { status: 'discarded'; sha: string; releaseRoot: string }
  | { status: 'absent'; sha: string }
  | { status: 'refused'; sha: string; reason: 'serving' | 'unreadable-state' };

/**
 * Remove a prepared candidate nothing is standing on.
 *
 * Until this existed the only way out was `rm -rf` on a release root of a
 * production host — an operation no message could name without asking an
 * operator to delete a path by hand, with no check that the generation was
 * idle and no record that it had gone. A release that failed during activation
 * left exactly that situation, and four gigabytes sat through three attempts.
 *
 * The refusal is the same question `prepare` asks before replacing a
 * candidate, and it is asked here for the same reason: the failure being
 * guarded against is removing a release that is still serving. Positive proof
 * that another generation is current and settled, or the answer is no.
 */
export async function discardReleaseCandidate(
  options: ReleaseOptions,
): Promise<CandidateDiscardResult> {
  const layout = createReleaseLayout(options);
  if (!(await pathExists(layout.releaseRoot))) {
    return { status: 'absent', sha: options.sha };
  }
  /*
   * Both answers this decision rests on are read or the candidate stays: the candidate's own
   * metadata, and which generation `current` names. A current link that points outside the
   * releases root, or cannot be read, is a refusal of the layout itself, not "nothing is
   * active"; reading it as no active release would delete the tree the link may be serving.
   * The cause goes to the log because the result names only the refusal.
   */
  const refuseUnreadable = (what: string, cause: unknown): CandidateDiscardResult => {
    console.error(`candidate-discard-unreadable: ${what}`, cause);
    return { status: 'refused', sha: options.sha, reason: 'unreadable-state' };
  };
  let metadata: Awaited<ReturnType<typeof readReleaseRetentionMetadata>>;
  try {
    metadata = await readReleaseRetentionMetadata(layout);
  } catch (cause) {
    return refuseUnreadable('candidate metadata', cause);
  }
  let activeSha: string | null;
  try {
    activeSha = await getActiveReleaseSha(layout);
  } catch (cause) {
    return refuseUnreadable('current release link', cause);
  }
  // tolerates: metadata of the active release that cannot be read; it reads as "not settled", which keeps the candidate bound.
  const activeRetention =
    activeSha !== null && activeSha !== options.sha
      ? await readReleaseRetentionMetadata(
          createReleaseLayout({ ...options, sha: activeSha }),
        ).catch(() => null)
      : null;
  if (
    candidateIsBound({
      sha: options.sha,
      activeSha,
      metadata,
      activeActivationSettled: activationIsSettled(activeRetention),
    })
  ) {
    return { status: 'refused', sha: options.sha, reason: 'serving' };
  }
  // tolerates: older or partial candidate metadata that cannot parse the full schema; product retraction only runs when complete metadata exists.
  const productRelease = (await readReleaseMetadata(layout).catch(() => null))
    ?.productRelease;
  await runStageCommand({
    command: 'git',
    args: ['worktree', 'remove', '--force', layout.releaseRoot],
    cwd: layout.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  }).catch(async () => {
    await rm(layout.releaseRoot, { recursive: true, force: true });
  });
  await runStageCommand({
    command: 'git',
    args: ['worktree', 'prune'],
    cwd: layout.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    output: 'operator',
    timeoutMs: STAGE_COMMAND_CEILING_MS,
  });
  await rm(layout.rehearsalReceiptPath, { force: true });
  if (options.project.productRelease && productRelease) {
    await retractUnverifiedProductTarget({
      registryFile: options.project.productRelease.registryFile,
      unitId: productRelease.release.unit.id,
      version: productRelease.release.version,
      target: options.project.productRelease.target,
    });
  }
  return { status: 'discarded', sha: options.sha, releaseRoot: layout.releaseRoot };
}
