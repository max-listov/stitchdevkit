import { copyFile, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWith,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';

/**
 * The candidate of a release that is proved before it is committed.
 *
 * The gates take almost all of a release, and a red found there costs a new commit and the gates
 * again. So the candidate can be the working tree as it stands: the tree git would commit with
 * everything added, made into a commit object whose parent is HEAD, with the message the release
 * commit will carry. Nothing the operator sees moves, not HEAD, not the branch, not the index, and
 * the commit object is pinned by `PREPARED_CANDIDATE_REF` so a gc keeps it. The gate of the node
 * and the check on a clean runner both judge that one commit, at the same time.
 *
 * Releasing it is then adopting it: the branch moves to that same commit. Adoption is refused
 * unless the commit is still exactly the working tree on top of HEAD; any edit after the proof
 * means proving again.
 */
export const PREPARED_CANDIDATE_REF = 'refs/devkit/prepared-candidate';

/** Where a candidate branch is pushed unless the library names another prefix. */
export const CANDIDATE_BRANCH_PREFIX = 'release-candidate/';

/** The branch a candidate is pushed to for a workflow run; one per candidate, never rewritten. */
export const candidateBranch = (
  version: string,
  sha: string,
  prefix: string = CANDIDATE_BRANCH_PREFIX,
) => `${prefix}${version}-${sha.slice(0, 12)}`;

const GIT_TIMEOUT_MS = 60_000;
const GIT_OUTPUT_MAX_BYTES = 1024 * 1024;

/** git in one checkout, optionally against an index file of its own; throws on a non-zero exit. */
export type ReleaseGit = (
  args: readonly string[],
  options?: { readonly indexFile?: string },
) => Promise<string>;

export function checkoutGit(root: string): ReleaseGit {
  return async (args, options = {}) => {
    const outcome = await runFiniteCommand({
      argv: ['git', ...args],
      cwd: root,
      environment:
        options.indexFile === undefined
          ? 'ambient'
          : ambientEnvironmentWith({ GIT_INDEX_FILE: options.indexFile }),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: GIT_OUTPUT_MAX_BYTES } },
      timeoutMs: GIT_TIMEOUT_MS,
    });
    if (outcome.exitCode !== 0)
      throw new Error(
        `git ${args.join(' ')} failed: ${commandText(outcome, 'stderr', { trim: true, invalid: 'replace' })}`,
      );
    return commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
  };
}

/**
 * The tree of the working directory with every change and every file git does not ignore
 * added, computed in a copy of the index so the operator's own index is never touched.
 */
export async function workingTreeTree(git: ReleaseGit): Promise<string> {
  const gitDirectory = await git(['rev-parse', '--absolute-git-dir']);
  return await withRunScratch({ prefix: 'release-candidate' }, async (scratch) => {
    const indexFile = path.join(scratch.root, 'index');
    const original = path.join(gitDirectory, 'index');
    await copyFile(original, indexFile);
    /*
     * Git trusts an entry's cached stat only when the file is older than the index; a file
     * rewritten at the same size in the index's own second is "racily clean" and is hashed again.
     * A copy written now would make every such file look settled, and the candidate would carry
     * its old bytes, so the copy keeps the original's times (rounded down, the safe direction).
     */
    const times = await stat(original);
    await utimes(indexFile, times.atime, times.mtime);
    await git(['add', '--all'], { indexFile });
    return await git(['write-tree'], { indexFile });
  });
}

interface ReleaseCandidate {
  sha: string;
  /** `true` when the candidate already is HEAD: the tree had nothing to commit. */
  committed: boolean;
}

async function preparedCandidate(
  git: ReleaseGit,
): Promise<{ sha: string; parent: string; tree: string } | null> {
  const listed = await git([
    'for-each-ref',
    '--format=%(objectname)',
    PREPARED_CANDIDATE_REF,
  ]);
  if (listed === '') return null;
  const [parent = '', tree = ''] = (
    await git(['show', '--no-patch', '--format=%P%n%T', listed])
  ).split('\n');
  return { sha: listed, parent, tree };
}

/**
 * The candidate the current tree stands for, or `null` when it has none yet: HEAD when the tree
 * has nothing to commit, otherwise the prepared commit that is exactly this tree on top of HEAD.
 */
export async function resolveCandidate(
  git: ReleaseGit,
): Promise<ReleaseCandidate | null> {
  const head = await git(['rev-parse', 'HEAD']);
  const headTree = await git(['rev-parse', 'HEAD^{tree}']);
  const tree = await workingTreeTree(git);
  if (tree === headTree) return { sha: head, committed: true };
  const prepared = await preparedCandidate(git);
  return prepared !== null && prepared.parent === head && prepared.tree === tree
    ? { sha: prepared.sha, committed: false }
    : null;
}

async function authorIdentityRefusal(git: ReleaseGit): Promise<string | null> {
  const identities: readonly { variable: string; role: string }[] = [
    { variable: 'GIT_AUTHOR_IDENT', role: 'author' },
    { variable: 'GIT_COMMITTER_IDENT', role: 'committer' },
  ];
  for (const { variable, role } of identities) {
    try {
      await git(['var', variable]);
    } catch {
      return `release-author-unknown: git has no ${role} identity for the release commit; set git config user.name and user.email, or run the release with the HOME of the account that set them`;
    }
  }
  return null;
}

/**
 * The candidate of this tree, made when it does not exist yet. A candidate already prepared for
 * exactly this tree is kept, so a release run again is proved against the same commit and the
 * proofs it already has still count.
 */
export async function prepareCandidate(
  git: ReleaseGit,
  messageFile: string | undefined,
): Promise<ReleaseCandidate> {
  const existing = await resolveCandidate(git);
  if (existing !== null) return existing;
  if (messageFile === undefined)
    throw new Error(
      'release-tree-dirty: the tree has uncommitted changes; name the message of the release commit with --message <file>',
    );
  const identity = await authorIdentityRefusal(git);
  if (identity) throw new Error(identity);
  const head = await git(['rev-parse', 'HEAD']);
  const tree = await workingTreeTree(git);
  let sha: string;
  try {
    sha = await git(['commit-tree', tree, '-p', head, '-F', messageFile]);
  } catch (error) {
    throw new Error(
      `release-commit-failed: the release commit could not be made on top of ${head.slice(0, 12)}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  await git(['update-ref', PREPARED_CANDIDATE_REF, sha]);
  return { sha, committed: false };
}

/**
 * Move the branch to the candidate. The branch moves only from the HEAD the candidate was made
 * on, so a commit made meanwhile refuses instead of being overwritten.
 *
 * A release killed between the move of the branch and the write of the index leaves HEAD on the
 * candidate and the index one commit behind; the next run finds the tree already committed and
 * brings the index to HEAD, which changes no file.
 */
export async function adoptCandidate(
  git: ReleaseGit,
  expectedSha?: string,
): Promise<{ sha: string; adopted: boolean }> {
  const candidate = await resolveCandidate(git);
  if (candidate === null)
    throw new Error(
      'release-candidate-moved: the tree or HEAD changed after the candidate was proved; run the release again',
    );
  if (expectedSha !== undefined && candidate.sha !== expectedSha)
    throw new Error(
      `release-candidate-moved: expected candidate ${expectedSha.slice(0, 12)}, but the tree now resolves to ${candidate.sha.slice(0, 12)}; run the release again`,
    );
  if (candidate.committed) {
    const staged = await git(['diff', '--cached', '--name-only', 'HEAD']);
    if (staged !== '') {
      await git(['read-tree', 'HEAD']);
      await git(['update-index', '-q', '--refresh']);
    }
    const prepared = await preparedCandidate(git);
    if (prepared !== null && prepared.sha === candidate.sha)
      await git(['update-ref', '-d', PREPARED_CANDIDATE_REF, prepared.sha]);
    return { sha: candidate.sha, adopted: false };
  }
  const branch = await git(['symbolic-ref', '--quiet', 'HEAD']);
  const head = await git(['rev-parse', 'HEAD']);
  await git([
    'update-ref',
    '-m',
    'release: adopt the proved candidate',
    branch,
    candidate.sha,
    head,
  ]);
  await git(['read-tree', candidate.sha]);
  await git(['update-index', '-q', '--refresh']);
  await git(['update-ref', '-d', PREPARED_CANDIDATE_REF, candidate.sha]);
  return { sha: candidate.sha, adopted: true };
}

/** The candidate of the tree as it stands, refused by name when the tree moved after it was made. */
export async function requireCandidate(
  git: ReleaseGit,
  expectedSha?: string,
): Promise<ReleaseCandidate> {
  const candidate = await resolveCandidate(git);
  if (candidate === null)
    throw new Error(
      'release-candidate-moved: the tree or HEAD changed after the candidate was made; run the release again',
    );
  if (expectedSha !== undefined && candidate.sha !== expectedSha)
    throw new Error(
      `release-candidate-moved: expected candidate ${expectedSha.slice(0, 12)}, but the tree now resolves to ${candidate.sha.slice(0, 12)}; run the release again`,
    );
  return candidate;
}

const COMMIT_SHA_PATTERN = /^[0-9a-f]{40}$/;

/**
 * Verify that `HEAD` still resolves to the commit of every release tag (and, when supplied by a
 * full release run, the pinned candidate SHA). Enforced before every post-push stage so assembly,
 * signing and publication cannot read a moved checkout.
 */
export async function requireHeadAtReleaseTags(
  git: ReleaseGit,
  tags: readonly string[],
  expectedSha?: string,
): Promise<string> {
  const head = await git(['rev-parse', 'HEAD']);
  if (!COMMIT_SHA_PATTERN.test(head))
    throw new Error(
      `release-candidate-moved: git rev-parse HEAD did not return a commit SHA (got ${JSON.stringify(head)})`,
    );
  for (const tag of tags) {
    let tagged: string;
    try {
      tagged = await git([
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/tags/${tag}^{commit}`,
      ]);
    } catch (cause) {
      throw new Error(
        `release-candidate-moved: release tag ${tag} could not be resolved (HEAD is ${head}); run the release again`,
        { cause },
      );
    }
    if (!COMMIT_SHA_PATTERN.test(tagged))
      throw new Error(
        `release-candidate-moved: release tag ${tag} did not resolve to a commit SHA (got ${JSON.stringify(tagged)}, HEAD is ${head}); run the release again`,
      );
    if (head !== tagged)
      throw new Error(
        `release-candidate-moved: HEAD is ${head}, but release tag ${tag} points to ${tagged}; run the release again`,
      );
  }
  if (expectedSha !== undefined && head !== expectedSha)
    throw new Error(
      `release-candidate-moved: HEAD is ${head}, but this release was pinned to ${expectedSha}; run the release again`,
    );
  return head;
}
