import {
  DEFAULT_PRODUCT_VERSION_PUSH_TIMEOUT_MS,
  publishProductVersion,
} from '../product/product-version-git.ts';
import {
  adoptCandidate,
  CANDIDATE_BRANCH_PREFIX,
  candidateBranch,
  checkoutGit,
  prepareCandidate,
  type ReleaseGit,
  requireCandidate,
} from './candidate.ts';
import { type ReleaseContext, releaseAnswer } from './commands.ts';
import type { LibraryProof, NodeReceiptProof } from './contract.ts';
import { assertOriginMatchesRepository } from './origin.ts';
import {
  requireFreshReceipt,
  requireGreenWorkflowRun,
  workflowProofEvent,
} from './proofs.ts';

/*
 * The stages of a library release that happen in the checkout: the candidate, the release commit,
 * its tags and the push. Each passes over what an earlier run already did.
 */

/** Whether every release tag already names `sha` both locally and on `origin`. */
async function allTagsPublishedAt(
  context: ReleaseContext,
  tags: readonly string[],
  sha: string,
): Promise<boolean> {
  if (tags.length === 0) return false;
  for (const tag of tags) {
    const local = await context.commands.capture([
      'git',
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/tags/${tag}^{commit}`,
    ]);
    if (local.exitCode !== 0 || local.stdout !== sha) return false;
  }
  const refs = tags.flatMap((tag) => [`refs/tags/${tag}`, `refs/tags/${tag}^{}`]);
  const remote = await context.commands.capture([
    'git',
    'ls-remote',
    '--tags',
    'origin',
    ...refs,
  ]);
  if (remote.exitCode !== 0 || remote.stdout === '') return false;
  const resolved = new Map<string, string>();
  for (const row of remote.stdout.split(/\r?\n/)) {
    const [oid = '', ref = ''] = row.split('\t');
    if (oid === '' || ref === '') continue;
    if (ref.endsWith('^{}')) resolved.set(ref.slice(0, -3), oid);
    else if (!resolved.has(ref)) resolved.set(ref, oid);
  }
  return tags.every((tag) => resolved.get(`refs/tags/${tag}`) === sha);
}

/**
 * The candidate commit of this tree, pushed where a workflow run can check it out. The
 * operator's branch does not move and nothing is tagged: a candidate branch is a proposal.
 *
 * When `expectedSha` is set (by `runLibraryRelease` or `--candidate <sha>`), the live checkout
 * must still resolve to that exact prepared commit — never preparing a fresh commit — and any
 * drift refuses with `release-candidate-moved` before pushing anything. When the tree is already
 * committed and every declared release tag already points to that commit locally and on `origin`,
 * the push of the deleted candidate branch is skipped so post-push retries do not dispatch a
 * duplicate workflow run on the candidate branch.
 */
export async function candidateStage(
  context: ReleaseContext,
  input: {
    repository: string;
    messageFile: string | undefined;
    expectedSha?: string;
    git?: ReleaseGit;
    branchPrefix?: string;
    pushTimeoutMs?: number;
    tags?: () => Promise<readonly string[]>;
    verifyOrigin?: (input: { root: string; repository: string }) => Promise<void>;
  },
): Promise<void> {
  const git = input.git ?? checkoutGit(context.root);
  const candidate =
    input.expectedSha === undefined
      ? await prepareCandidate(git, input.messageFile)
      : await requireCandidate(git, input.expectedSha);
  await (
    input.verifyOrigin ?? (() => assertOriginMatchesRepository(context, input.repository))
  )({ root: context.root, repository: input.repository });
  if (candidate.committed && input.tags !== undefined) {
    const tagNames = await input.tags();
    if (await allTagsPublishedAt(context, tagNames, candidate.sha)) {
      context.say(
        `✓ candidate: ${candidate.sha.slice(0, 12)} is already tagged on origin (${tagNames.join(', ')}); skipping candidate branch push`,
      );
      return;
    }
  }
  const branch = candidateBranch(context.version, candidate.sha, input.branchPrefix);
  await releaseAnswer(
    context,
    ['git', 'push', '--quiet', 'origin', `${candidate.sha}:refs/heads/${branch}`],
    { timeoutMs: input.pushTimeoutMs ?? DEFAULT_PRODUCT_VERSION_PUSH_TIMEOUT_MS },
  );
  context.say(
    `✓ candidate: ${candidate.sha.slice(0, 12)} ${candidate.committed ? 'is HEAD' : 'is this tree on top of HEAD'}, pushed as ${branch}`,
  );
}

const receiptsOf = (proofs: readonly LibraryProof[]): NodeReceiptProof[] =>
  proofs.filter((proof): proof is NodeReceiptProof => proof.kind === 'node-receipt');

/**
 * The release commit: the branch moves to the proved candidate. A clean tree is already its own
 * release commit. An edit after the node's proofs is refused, because the commit must be the tree
 * they proved.
 */
export async function commitStage(
  context: ReleaseContext,
  input: { proofs: readonly LibraryProof[]; expectedSha?: string; git?: ReleaseGit },
): Promise<void> {
  for (const proof of receiptsOf(input.proofs)) await requireFreshReceipt(context, proof);
  const adopted = await adoptCandidate(
    input.git ?? checkoutGit(context.root),
    input.expectedSha,
  );
  context.say(
    adopted.adopted
      ? `✓ commit: the branch moved to the proved candidate ${adopted.sha}`
      : `✓ commit: HEAD ${adopted.sha.slice(0, 12)} already is the release commit`,
  );
}

/** Whether a tag already names HEAD (`true`) or does not exist (`false`); naming another commit refuses. */
async function existingTag(
  context: ReleaseContext,
  tag: string,
  head: string,
): Promise<boolean> {
  const existing = await context.commands.capture([
    'git',
    'rev-parse',
    '--verify',
    '--quiet',
    `refs/tags/${tag}^{commit}`,
  ]);
  if (existing.exitCode !== 0) return false;
  if (existing.stdout === head) return true;
  const published = await releaseAnswer(context, [
    'git',
    'ls-remote',
    '--tags',
    'origin',
    `refs/tags/${tag}`,
  ]);
  throw new Error(
    published === ''
      ? `release-tag-stale: ${tag} names ${existing.stdout.slice(0, 12)} on this machine only, and HEAD is ${head.slice(0, 12)}; it was never published, delete it with git tag -d ${tag} and run the release again`
      : `release-tag-moved: ${tag} is published and names ${existing.stdout.slice(0, 12)}, and HEAD is ${head.slice(0, 12)}; a published tag is never moved, release a new version`,
  );
}

/**
 * The annotated tags of the release on HEAD. Every tag is looked at before any is made, so one
 * that names another commit refuses the release with nothing tagged. New tags ask for every proof
 * themselves, so a tag made by hand with this stage is held to the same evidence as one made by
 * the whole release. A published tag is never moved; a tag that never left this machine is named
 * as such.
 */
export async function tagStage(
  context: ReleaseContext,
  input: {
    repository: string;
    tags: readonly { name: string; message: string }[];
    proofs: readonly LibraryProof[];
    project?: string;
    progressRoot?: string;
    environment?: Readonly<Record<string, string | undefined>>;
    expectedSha?: string;
    branchPrefix?: string;
    /** What the repository refuses to tag, asked once before new tags are made. */
    refusal?: () => Promise<string | null>;
    watch?: (runId: number) => Promise<void>;
    sleep?: (milliseconds: number) => Promise<void>;
    retryPollMs?: number;
    now?: () => number;
  },
): Promise<void> {
  const head = await releaseAnswer(context, ['git', 'rev-parse', 'HEAD']);
  if (input.expectedSha !== undefined && head !== input.expectedSha)
    throw new Error(
      `release-candidate-moved: expected HEAD ${input.expectedSha.slice(0, 12)}, found ${head.slice(0, 12)}; run the release again`,
    );
  const missing: { name: string; message: string }[] = [];
  for (const tag of input.tags) {
    if (await existingTag(context, tag.name, head))
      context.say(`✓ tag: ${tag.name} already names HEAD`);
    else missing.push(tag);
  }
  if (missing.length === 0) return;
  for (const proof of receiptsOf(input.proofs)) await requireFreshReceipt(context, proof);
  for (const proof of input.proofs)
    if (proof.kind === 'workflow-run') {
      const event = workflowProofEvent(proof);
      const branch =
        proof.start === undefined
          ? candidateBranch(context.version, head, input.branchPrefix)
          : undefined;
      await requireGreenWorkflowRun(context, {
        repository: input.repository,
        workflow: proof.workflow,
        voice: proof.start ?? proof.settle,
        sha: head,
        ...(event === undefined ? {} : { event }),
        ...(branch === undefined ? {} : { branch }),
        ...(input.project === undefined ? {} : { project: input.project }),
        ...(input.progressRoot === undefined ? {} : { progressRoot: input.progressRoot }),
        ...(input.environment === undefined ? {} : { environment: input.environment }),
        ...(proof.watchTimeoutMs === undefined
          ? {}
          : { watchTimeoutMs: proof.watchTimeoutMs }),
        ...(proof.retryWaitMs === undefined ? {} : { retryWaitMs: proof.retryWaitMs }),
        ...(input.retryPollMs === undefined ? {} : { retryPollMs: input.retryPollMs }),
        ...(input.now === undefined ? {} : { now: input.now }),
        ...(input.watch === undefined ? {} : { watch: input.watch }),
        ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
      });
    }
  const refusal = (await input.refusal?.()) ?? null;
  if (refusal) throw new Error(refusal);
  for (const tag of missing) {
    await releaseAnswer(context, [
      'git',
      'tag',
      '--annotate',
      tag.name,
      '--message',
      tag.message,
      head,
    ]);
    context.say(`✓ tag: ${tag.name} names ${head.slice(0, 12)}`);
  }
}

/**
 * The branch and every tag leave this machine together, or none does; an origin that already
 * holds them, or whose branch has since moved past the release, is left as it is. The candidate
 * branches of this version are then removed: they were proposals, and the tags are the answer.
 */
export async function pushStage(
  context: ReleaseContext,
  input: {
    repository: string;
    tags: readonly [string, ...string[]];
    expectedSha?: string;
    branchPrefix?: string;
    pushTimeoutMs?: number;
    verifyOrigin?: (input: { root: string; repository: string }) => Promise<void>;
    publish?: typeof publishProductVersion;
  },
): Promise<void> {
  const branch = await releaseAnswer(context, ['git', 'symbolic-ref', '--short', 'HEAD']);
  const head = await releaseAnswer(context, ['git', 'rev-parse', 'HEAD']);
  if (input.expectedSha !== undefined && head !== input.expectedSha)
    throw new Error(
      `release-candidate-moved: expected HEAD ${input.expectedSha.slice(0, 12)}, found ${head.slice(0, 12)}; run the release again`,
    );
  await (
    input.verifyOrigin ?? (() => assertOriginMatchesRepository(context, input.repository))
  )({ root: context.root, repository: input.repository });
  await (input.publish ?? publishProductVersion)(context.root, branch, head, input.tags, {
    resume: async () => {},
    ...(input.pushTimeoutMs === undefined ? {} : { pushTimeoutMs: input.pushTimeoutMs }),
  });
  context.say(`✓ push: ${branch} and ${input.tags.join(', ')} are on origin`);
  const listed = await releaseAnswer(context, [
    'git',
    'ls-remote',
    '--heads',
    'origin',
    `refs/heads/${input.branchPrefix ?? CANDIDATE_BRANCH_PREFIX}${context.version}-*`,
  ]);
  const candidates = listed
    .split('\n')
    .map((row) => row.split('\t')[1] ?? '')
    .filter((ref) => ref.startsWith('refs/heads/'));
  if (candidates.length === 0) return;
  let cleanupFailure: string | null = null;
  try {
    const removed = await context.commands.capture(
      ['git', 'push', '--quiet', 'origin', '--delete', ...candidates],
      { timeoutMs: input.pushTimeoutMs ?? DEFAULT_PRODUCT_VERSION_PUSH_TIMEOUT_MS },
    );
    if (removed.exitCode !== 0)
      cleanupFailure = removed.stderr || removed.stdout || `exited ${removed.exitCode}`;
  } catch (error) {
    // tolerates: candidate branch deletion after an already-pushed release is best-effort; warn without failing pushStage.
    cleanupFailure = error instanceof Error ? error.message : String(error);
  }
  context.say(
    cleanupFailure === null
      ? `✓ push: removed ${candidates.length} candidate branch(es) of ${context.version}`
      : `! push: candidate branch(es) of ${context.version} stay on origin: ${cleanupFailure}`,
  );
}
