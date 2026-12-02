import { publishProductVersion } from '../../packages/sdk/release/src/product/product-version-git.ts';
import {
  adoptCandidate,
  checkoutGit,
  prepareCandidate,
  type ReleaseGit,
  resolveCandidate,
} from './candidate.ts';
import { type ReleaseContext, releaseAnswer } from './commands.ts';
import {
  type GateFreshnessReading,
  receiptOfTree,
  requireFreshGate,
  requireGreenCleanRunner,
  startCleanRunnerCheck,
} from './evidence.ts';

/**
 * The stages of a DevKit release that happen in the checkout: the candidate, its two proofs, the
 * release commit, its tag and the push. Each passes over what an earlier run already did.
 */
const CANDIDATE_BRANCH_PREFIX = 'release-candidate/';

/** The branch a candidate is pushed to for the clean runner; one per candidate, never rewritten. */
export const candidateBranch = (version: string, sha: string) =>
  `${CANDIDATE_BRANCH_PREFIX}${version}-${sha.slice(0, 12)}`;

async function requireCandidate(git: ReleaseGit) {
  const candidate = await resolveCandidate(git);
  if (candidate === null)
    throw new Error(
      'release-candidate-moved: the tree or HEAD changed after the candidate was made; run the release again',
    );
  return candidate;
}

/**
 * The candidate commit of this tree, pushed where the clean runner can check it out. The
 * operator's branch does not move and nothing is tagged: a candidate branch is a proposal.
 */
export async function candidateStage(
  context: ReleaseContext,
  input: { messageFile: string | undefined; git?: ReleaseGit },
): Promise<void> {
  const git = input.git ?? checkoutGit(context.root);
  const candidate = await prepareCandidate(git, input.messageFile);
  const branch = candidateBranch(context.version, candidate.sha);
  await releaseAnswer(
    context,
    ['git', 'push', '--quiet', 'origin', `${candidate.sha}:refs/heads/${branch}`],
    { timeoutMs: 300_000 },
  );
  context.say(
    `✓ candidate: ${candidate.sha.slice(0, 12)} ${candidate.committed ? 'is HEAD' : 'is this tree on top of HEAD'}, pushed as ${branch}`,
  );
}

/** Start the clean-runner check of the candidate; the node's gate runs while it does. */
export async function ciStage(
  context: ReleaseContext,
  input: { repository: string; git?: ReleaseGit },
): Promise<void> {
  const candidate = await requireCandidate(input.git ?? checkoutGit(context.root));
  await startCleanRunnerCheck(context, {
    repository: input.repository,
    ref: candidateBranch(context.version, candidate.sha),
    sha: candidate.sha,
  });
}

/**
 * The full gate of this exact tree: a receipt that still matches it, or the run that writes one.
 * A receipt is bound to file content, so the gates an operator ran before the release count, and
 * any edit after them means gating again here.
 */
export async function gatesStage(
  context: ReleaseContext,
  freshness: GateFreshnessReading = receiptOfTree,
): Promise<void> {
  const before = await freshness(context.root);
  if (before.status === 'fresh') {
    context.say('✓ gates: the full gate already proved this exact tree');
    return;
  }
  context.say(
    `→ gates: the receipt is ${before.status}${before.reason ? ` (${before.reason})` : ''}; running the full gate`,
  );
  const exitCode = await context.commands.terminal(['bun', 'run', 'gates']);
  if (exitCode !== 0)
    throw new Error(`release-gates-red: bun run gates exited ${exitCode}`);
  const after = await freshness(context.root);
  if (after.status !== 'fresh')
    throw new Error(
      `release-gates-unrecorded: the gates passed and left a ${after.status} receipt${after.reason ? ` (${after.reason})` : ''}; the tree changed while they ran`,
    );
  context.say('✓ gates: the full gate proved this exact tree');
}

/** Wait for the clean-runner check of the candidate; the release goes on only on green. */
export async function evidenceStage(
  context: ReleaseContext,
  input: {
    repository: string;
    git?: ReleaseGit;
    watch?: (runId: number) => Promise<void>;
  },
): Promise<void> {
  const candidate = await requireCandidate(input.git ?? checkoutGit(context.root));
  await requireGreenCleanRunner(context, {
    repository: input.repository,
    sha: candidate.sha,
    ...(input.watch === undefined ? {} : { watch: input.watch }),
  });
}

/**
 * The release commit: the branch moves to the proved candidate. A clean tree is already its own
 * release commit. An edit after the gates is refused, because the commit must be the tree the
 * gates proved.
 */
export async function commitStage(
  context: ReleaseContext,
  input: { git?: ReleaseGit; freshness?: GateFreshnessReading } = {},
): Promise<void> {
  await requireFreshGate(context, input.freshness);
  const adopted = await adoptCandidate(input.git ?? checkoutGit(context.root));
  context.say(
    adopted.adopted
      ? `✓ commit: the branch moved to the proved candidate ${adopted.sha}`
      : `✓ commit: HEAD ${adopted.sha.slice(0, 12)} already is the release commit`,
  );
}

/**
 * The annotated tag of the release on HEAD. The tag asks for both proofs itself, so a tag made by
 * hand with this stage is held to the same evidence as one made by the whole release. A published
 * tag is never moved; a tag that never left this machine is named as such.
 */
export async function tagStage(
  context: ReleaseContext,
  input: {
    repository: string;
    message: string;
    /** What the repository refuses to tag, asked once before a new tag is made. */
    refusal?: () => Promise<string | null>;
    freshness?: GateFreshnessReading;
    watch?: (runId: number) => Promise<void>;
  },
): Promise<void> {
  const { tag } = context;
  const head = await releaseAnswer(context, ['git', 'rev-parse', 'HEAD']);
  const existing = await context.commands.capture([
    'git',
    'rev-parse',
    '--verify',
    '--quiet',
    `refs/tags/${tag}^{commit}`,
  ]);
  if (existing.exitCode === 0) {
    if (existing.stdout === head) {
      context.say(`✓ tag: ${tag} already names HEAD`);
      return;
    }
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
  await requireFreshGate(context, input.freshness);
  await requireGreenCleanRunner(context, {
    repository: input.repository,
    sha: head,
    ...(input.watch === undefined ? {} : { watch: input.watch }),
  });
  const refusal = (await input.refusal?.()) ?? null;
  if (refusal) throw new Error(refusal);
  await releaseAnswer(context, [
    'git',
    'tag',
    '--annotate',
    tag,
    '--message',
    input.message,
    head,
  ]);
  context.say(`✓ tag: ${tag} names ${head.slice(0, 12)}`);
}

type PublishVersion = typeof publishProductVersion;

/**
 * The branch and the tag leave this machine together, or neither does; an origin that already
 * holds them, or whose branch has since moved past the release, is left as it is. The candidate
 * branches of this version are then removed: they were proposals, and the tag is the answer.
 */
export async function pushStage(
  context: ReleaseContext,
  publish: PublishVersion = publishProductVersion,
): Promise<void> {
  const { tag } = context;
  const branch = await releaseAnswer(context, ['git', 'symbolic-ref', '--short', 'HEAD']);
  const head = await releaseAnswer(context, ['git', 'rev-parse', 'HEAD']);
  await publish(context.root, branch, head, tag, { resume: async () => {} });
  context.say(`✓ push: ${branch} and ${tag} are on origin`);
  const listed = await releaseAnswer(context, [
    'git',
    'ls-remote',
    '--heads',
    'origin',
    `refs/heads/${CANDIDATE_BRANCH_PREFIX}${context.version}-*`,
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
