import { publishProductVersion } from '../product/product-version-git.ts';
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
import { requireFreshReceipt, requireGreenWorkflowRun } from './proofs.ts';

/*
 * The stages of a library release that happen in the checkout: the candidate, the release commit,
 * its tags and the push. Each passes over what an earlier run already did.
 */

/**
 * The candidate commit of this tree, pushed where a workflow run can check it out. The
 * operator's branch does not move and nothing is tagged: a candidate branch is a proposal.
 *
 * When `expectedSha` is set (by `runLibraryRelease` or `--candidate <sha>`), the live checkout
 * must still resolve to that exact prepared commit — never preparing a fresh commit — and any
 * drift refuses with `release-candidate-moved` before pushing anything.
 */
export async function candidateStage(
  context: ReleaseContext,
  input: {
    messageFile: string | undefined;
    expectedSha?: string;
    git?: ReleaseGit;
    branchPrefix?: string;
  },
): Promise<void> {
  const git = input.git ?? checkoutGit(context.root);
  const candidate =
    input.expectedSha === undefined
      ? await prepareCandidate(git, input.messageFile)
      : await requireCandidate(git, input.expectedSha);
  const branch = candidateBranch(context.version, candidate.sha, input.branchPrefix);
  await releaseAnswer(
    context,
    ['git', 'push', '--quiet', 'origin', `${candidate.sha}:refs/heads/${branch}`],
    { timeoutMs: 300_000 },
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
    expectedSha?: string;
    /** What the repository refuses to tag, asked once before a new tag is made. */
    refusal?: () => Promise<string | null>;
    watch?: (runId: number) => Promise<void>;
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
    if (proof.kind === 'workflow-run')
      await requireGreenWorkflowRun(context, {
        repository: input.repository,
        workflow: proof.workflow,
        voice: proof.start ?? proof.settle,
        sha: head,
        ...(input.watch === undefined ? {} : { watch: input.watch }),
      });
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
    tags: readonly [string, ...string[]];
    expectedSha?: string;
    branchPrefix?: string;
    publish?: typeof publishProductVersion;
  },
): Promise<void> {
  const branch = await releaseAnswer(context, ['git', 'symbolic-ref', '--short', 'HEAD']);
  const head = await releaseAnswer(context, ['git', 'rev-parse', 'HEAD']);
  if (input.expectedSha !== undefined && head !== input.expectedSha)
    throw new Error(
      `release-candidate-moved: expected HEAD ${input.expectedSha.slice(0, 12)}, found ${head.slice(0, 12)}; run the release again`,
    );
  await (input.publish ?? publishProductVersion)(context.root, branch, head, input.tags, {
    resume: async () => {},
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
  const removed = await context.commands.capture(
    ['git', 'push', '--quiet', 'origin', '--delete', ...candidates],
    { timeoutMs: 300_000 },
  );
  context.say(
    removed.exitCode === 0
      ? `✓ push: removed ${candidates.length} candidate branch(es) of ${context.version}`
      : `! push: candidate branch(es) of ${context.version} stay on origin: ${removed.stderr}`,
  );
}
