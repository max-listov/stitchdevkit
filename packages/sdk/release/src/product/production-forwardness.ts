import {
  REPOSITORY_CONTENT_MAX_BYTES,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../engine/command.ts';
import { SNAPSHOT_REF_PREFIX } from '../transports/snapshot-tree.ts';

/**
 * The release would drop commits production is running. The deploy transport answers
 * "not forward" for exactly this error and lets every other failure (an unreadable
 * repository, a git that did not answer) propagate as a failure.
 */
export class ForwardnessViolation extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ForwardnessViolation';
  }
}

/**
 * Whether releasing `targetSha` would move production forward.
 *
 * The invariant is unchanged: production must never go backwards. What changes
 * is that a synthetic commit is not history. A workspace revision captured with `--dirty`
 * lives only under `refs/devkit/snapshots/<sha>` — the branch deliberately never
 * moves for it — so demanding that production's active commit be an ancestor of
 * the next release made the ordinary return to a committed release impossible.
 * The only way out was to merge machine-authored commits into the branch, which
 * is precisely what the snapshot contract promises never happens; one consumer
 * did exactly that, and the merge it produced carried no bytes at all.
 *
 * So the question is asked about real history: of everything production has
 * that the target lacks, anything not named by a snapshot ref is a commit the
 * release would abandon. On a committed production this is the old rule
 * verbatim — there are no snapshot refs to excuse anything.
 *
 * A commit this repository cannot read is never excused. Fetching it would be
 * the difference between "already released" and "silently reverted", and a
 * fetch is not this function's to perform.
 */
export async function assertReleaseMovesForward(input: {
  repositoryRoot: string;
  branch: string;
  activeSha: string;
  targetSha: string;
  gitExecutable?: string;
}): Promise<void> {
  const git = input.gitExecutable ?? 'git';
  if (input.activeSha === input.targetSha) return;
  /*
   * Named before git names it. A commit this repository cannot read is the one
   * case where the raw plumbing error ("bad object") tells the operator nothing
   * about which side is missing, and the recovery differs per side.
   */
  const assertReadable = async (role: string, sha: string): Promise<void> => {
    const readable = await runStageCommand({
      command: git,
      args: ['cat-file', '-e', `${sha}^{commit}`],
      cwd: input.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
    if (readable.exitCode !== 0) {
      throw new Error(
        `Cannot judge this release: the ${role} commit ${sha} is unknown to this repository. ` +
          `If production is on a workspace snapshot, its commit lives only under its own ref: git fetch origin '${SNAPSHOT_REF_PREFIX}/*:${SNAPSHOT_REF_PREFIX}/*'`,
      );
    }
  };
  await assertReadable('production', input.activeSha);
  await assertReadable('release', input.targetSha);
  const abandoned = (
    await runStageCommand({
      command: git,
      args: ['rev-list', input.activeSha, '--not', input.targetSha],
      cwd: input.repositoryRoot,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
    })
  ).stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (abandoned.length === 0) return;

  const committed: string[] = [];
  for (const sha of abandoned) {
    const snapshot = await isSnapshotCommit({
      repositoryRoot: input.repositoryRoot,
      sha,
      ...(input.gitExecutable ? { gitExecutable: input.gitExecutable } : {}),
    });
    /*
     * The excuse is for commits the branch never took, and that is checked
     * rather than trusted: this ref namespace is self-naming and pushed to
     * origin, so two `update-ref` calls could otherwise excuse ordinary branch
     * work — with descendants — out of production without a word.
     */
    const onBranch =
      snapshot &&
      (
        await runStageCommand({
          command: git,
          args: ['merge-base', '--is-ancestor', sha, `refs/heads/${input.branch}`],
          cwd: input.repositoryRoot,
          pathPolicy: 'bounded-system',
          descendants: 'terminate-after-leader',
          timeoutMs: STAGE_QUERY_TIMEOUT_MS,
          output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
        })
      ).exitCode === 0;
    if (!snapshot || onBranch) committed.push(sha);
  }
  if (committed.length === 0) return;
  throw new ForwardnessViolation(
    `Release ${input.targetSha.slice(0, 7)} would abandon ${committed.length} commit(s) production is running, starting at ${committed[0]?.slice(0, 7)}. ` +
      'Production only moves forward: rebase or merge that history into the release, or roll production back to it deliberately. ' +
      `If production is on a workspace snapshot this repository has not seen, fetch its ref first: git fetch origin '${SNAPSHOT_REF_PREFIX}/*:${SNAPSHOT_REF_PREFIX}/*'`,
  );
}

/**
 * Whether the exact commit production runs is a DevKit snapshot, not history.
 *
 * `for-each-ref` rather than `rev-parse`, because it is the form that separates
 * "no such ref" (exit 0, empty) from "this is not a repository" (exit 128).
 * The two must not share an answer: a repository that cannot be read would
 * otherwise report "not a snapshot", and a return from a workspace revision would quietly
 * plan selectively.
 * A rollback summary also checks the published ref on origin: a fresh clone or
 * local ref cleanup must not make a published snapshot look like public history.
 */
export async function isSnapshotCommit(input: {
  repositoryRoot: string;
  sha: string;
  gitExecutable?: string;
  remote?: 'origin';
  timeoutMs?: number;
}): Promise<boolean> {
  const ref = `${SNAPSHOT_REF_PREFIX}/${input.sha}`;
  const named = await runStageCommand({
    command: input.gitExecutable ?? 'git',
    args: input.remote
      ? ['ls-remote', '--refs', input.remote, ref]
      : ['for-each-ref', '--format=%(objectname)', ref],
    cwd: input.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: input.timeoutMs ?? STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (named.exitCode !== 0) {
    throw new Error(
      `Cannot read snapshot refs in ${input.repositoryRoot}: ${named.stderr || 'git failed'}`,
    );
  }
  if (!input.remote) return named.stdout === input.sha;
  if (named.stdout === '') return false;
  if (named.stdout !== `${input.sha}\t${ref}`)
    throw new Error('Published snapshot reference does not name its exact source');
  return true;
}

/**
 * Paths where the release differs from what production is serving right now.
 *
 * Reported, never judged. A snapshot carries refreshed derived files by
 * construction — evidence, lockfiles — so no committed release ever reproduces
 * its bytes exactly; a check built on that comparison would refuse almost every
 * correct return and teach its own override. The operator is shown what moves
 * instead, which is the thing they can actually act on.
 */
export async function pathsDivergingFromProduction(input: {
  repositoryRoot: string;
  activeSha: string;
  targetSha: string;
  gitExecutable?: string;
}): Promise<string[]> {
  const diff = await runStageCommand({
    command: input.gitExecutable ?? 'git',
    args: ['diff', '--name-only', input.activeSha, input.targetSha],
    cwd: input.repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: REPOSITORY_CONTENT_MAX_BYTES }, exit: 'judge' },
  });
  if (diff.exitCode !== 0) return [];
  return diff.stdout
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}
