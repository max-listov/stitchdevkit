#!/usr/bin/env bun
import { copyFile, stat, utimes } from 'node:fs/promises';
import path from 'node:path';
import {
  ambientEnvironmentWith,
  commandText,
  runFiniteCommand,
  withRunScratch,
} from 'stitchdevkit';

/**
 * The candidate of a release that is gated before it is committed.
 *
 * The gates under the gate account take almost all of a release, and a red found there
 * costs a new commit and the gates again. So the candidate can be the working tree as it
 * stands: the tree git would commit with everything added, made into a commit object whose
 * parent is HEAD, with the message the release commit will carry. Nothing the operator
 * sees moves — not HEAD, not the branch, not the index — and the commit object is pinned
 * by `PREPARED_CANDIDATE_REF` so that the transaction's clone carries it and a gc keeps it.
 *
 * Releasing it is then adopting it: the branch is moved to that same commit, so the
 * sealed candidate does not change and the transaction resumes after the gates it
 * already passed. Adoption is refused unless the commit is still exactly the working
 * tree on top of HEAD; any edit after the gates means gating again.
 */
export const PREPARED_CANDIDATE_REF = 'refs/devkit/prepared-candidate';

const GIT_TIMEOUT_MS = 60_000;
const GIT_OUTPUT_MAX_BYTES = 1024 * 1024;

/** git in one checkout, optionally against an index file of its own; throws on a non-zero exit. */
export type CandidateGit = (
  args: readonly string[],
  options?: { readonly indexFile?: string },
) => Promise<string>;

export function checkoutGit(root: string): CandidateGit {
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
export async function workingTreeTree(git: CandidateGit): Promise<string> {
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

export interface PreparedCandidate {
  sha: string;
  parent: string;
  tree: string;
}

export async function readPreparedCandidate(
  git: CandidateGit,
): Promise<PreparedCandidate | null> {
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
 * The refusal of a release whose commit git could not sign with an author, or null. Asked before
 * the commit is made: `commit-tree` without an identity threw out of the release, and the operator
 * read lines of this file and git's own prompt instead of a refusal. A unit started without the
 * `HOME` that holds the identity is the usual way to get here.
 */
async function authorIdentityRefusal(git: CandidateGit): Promise<string | null> {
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

export type ReleaseCandidate =
  | { candidateSha: string; adopt: boolean }
  | { refusal: string };

/**
 * Which commit a release seals. A clean tree releases HEAD. A dirty tree is gated as a
 * prepared candidate (the release's commit message is required for it) and released only
 * when the candidate prepared earlier is still exactly the working tree on top of HEAD.
 */
export async function resolveReleaseCandidate(
  git: CandidateGit,
  input: { gatesOnly: boolean; messageFile?: string },
): Promise<ReleaseCandidate> {
  const head = await git(['rev-parse', 'HEAD']);
  const headTree = await git(['rev-parse', 'HEAD^{tree}']);
  const tree = await workingTreeTree(git);
  if (tree === headTree) return { candidateSha: head, adopt: false };
  if (input.gatesOnly) {
    if (input.messageFile === undefined)
      return {
        refusal:
          'release-tree-dirty: gate an uncommitted tree with --gates-only --message <file> --work-items <file>, the message the release commit will carry and the tasks it carries',
      };
    const identity = await authorIdentityRefusal(git);
    if (identity) return { refusal: identity };
    let sha: string;
    try {
      sha = await git(['commit-tree', tree, '-p', head, '-F', input.messageFile]);
    } catch (error) {
      return {
        refusal: `release-candidate-commit-failed: the release commit could not be made on top of ${head.slice(0, 12)}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    await git(['update-ref', PREPARED_CANDIDATE_REF, sha]);
    return { candidateSha: sha, adopt: false };
  }
  const prepared = await readPreparedCandidate(git);
  if (prepared !== null && prepared.parent === head && prepared.tree === tree)
    return { candidateSha: prepared.sha, adopt: true };
  return {
    refusal:
      prepared === null
        ? 'release-tree-dirty: commit the release, or gate the tree first with --gates-only --message <file> --work-items <file>'
        : 'release-candidate-moved: the tree or HEAD changed after the prepared candidate was gated; gate it again with --gates-only --message <file> --work-items <file>',
  };
}

/**
 * Move the current branch to the prepared candidate: compare-and-swap from HEAD, then the
 * index to the candidate's tree, which is the working tree, so nothing is left staged or
 * unstaged of what was released. The pin is dropped once the branch holds the commit.
 */
export async function adoptPreparedCandidate(
  git: CandidateGit,
  candidateSha: string,
): Promise<void> {
  const branch = await git(['symbolic-ref', '--quiet', 'HEAD']);
  const head = await git(['rev-parse', 'HEAD']);
  const prepared = await readPreparedCandidate(git);
  const tree = await workingTreeTree(git);
  if (
    prepared === null ||
    prepared.sha !== candidateSha ||
    prepared.parent !== head ||
    prepared.tree !== tree
  )
    throw new Error(
      `release-candidate-moved: ${candidateSha.slice(0, 12)} is not the working tree on top of ${head.slice(0, 12)}; gate it again with --gates-only --message <file> --work-items <file>`,
    );
  await git([
    'update-ref',
    '-m',
    'release: adopt the gated candidate',
    branch,
    candidateSha,
    head,
  ]);
  await git(['read-tree', candidateSha]);
  await git(['update-index', '-q', '--refresh']);
  await git(['update-ref', '-d', PREPARED_CANDIDATE_REF, candidateSha]);
}

/** `bun scripts/release-candidate.ts adopt <sha>`: the first stage of releasing a prepared candidate. */
if (import.meta.main) {
  const [command, candidateSha] = Bun.argv.slice(2);
  if (command !== 'adopt' || !candidateSha || Bun.argv.length !== 4) {
    console.error('Usage: bun scripts/release-candidate.ts adopt <candidate-sha>');
    process.exit(2);
  }
  await adoptPreparedCandidate(checkoutGit(process.cwd()), candidateSha);
  console.log(`✓ branch moved to the gated candidate ${candidateSha}`);
}
