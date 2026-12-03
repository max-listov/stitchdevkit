import {
  findWorkflowRun,
  parseWorkflowRunId,
  readWorkflowRun,
  type WorkflowRun,
  WorkflowWatchError,
  watchWorkflowRun,
} from '../transports/workflow-run.ts';
import {
  candidateBranch,
  checkoutGit,
  type ReleaseGit,
  requireCandidate,
} from './candidate.ts';
import { type ReleaseContext, releaseAnswer } from './commands.ts';
import type { NodeReceiptProof, WorkflowRunProof } from './contract.ts';

/**
 * What proves a candidate fit to tag: every proof the library declares, and each judges the same
 * candidate. A node's proof judges the exact tree with the checks that cannot leave the machine; a
 * workflow run judges the exact commit on a clean runner. A workflow run starts before the node's
 * proofs and is waited for after them, so asking for both costs no time over the slower one.
 */

/**
 * How long a run a stage just dispatched may take to appear in GitHub's list of runs, and how
 * often it is asked. Dispatch answers with the run's URL before the list carries it: the run of
 * 0.298.0 was listed by `gh run view` right after the release had found no run for its commit
 * 1.3 s after the dispatch (`release-ci-evidence-missing`).
 */
export const CI_RUN_LISTING_WAIT_MS = 60_000;
export const CI_RUN_LISTING_POLL_MS = 5_000;

const settled = (run: WorkflowRun) => run.status === 'completed';
const green = (run: WorkflowRun) => settled(run) && run.conclusion === 'success';

/** The latest run of `workflow` for exactly this commit, asked through the stage's commands. */
export async function workflowRunOf(
  context: ReleaseContext,
  input: {
    repository: string;
    workflow: string;
    sha: string;
    event?: string;
    branch?: string;
  },
): Promise<WorkflowRun | null> {
  return await findWorkflowRun({
    ...input,
    cwd: context.root,
    /* The stage's commands keep their own deadline (120 s), as every forge query of a release does. */
    execute: async (spec) => await context.commands.capture([spec.command, ...spec.args]),
  });
}

/** The stage a workflow-run proof speaks as: the one that starts it, or the one that waits. */
const voiceOf = (proof: WorkflowRunProof) => proof.start ?? proof.settle;

/**
 * Start the workflow run of the candidate and do not wait for it: the node's proofs run meanwhile.
 * A run of this commit that is green or still going is kept; a red one is started again, because
 * a release run a second time is the operator saying the cause is gone.
 */
export async function startWorkflowRun(
  context: ReleaseContext,
  input: { repository: string; proof: WorkflowRunProof; ref: string; sha: string },
): Promise<void> {
  const { proof } = input;
  const existing = await workflowRunOf(context, {
    repository: input.repository,
    workflow: proof.workflow,
    sha: input.sha,
  });
  if (existing !== null && (green(existing) || !settled(existing))) {
    context.say(
      `✓ ${voiceOf(proof)}: run ${existing.id} of ${input.sha.slice(0, 12)} is ${green(existing) ? 'green' : 'in progress'}`,
    );
    return;
  }
  const dispatched = await releaseAnswer(context, [
    'gh',
    'workflow',
    'run',
    proof.workflow,
    '--repo',
    input.repository,
    '--ref',
    input.ref,
  ]);
  context.say(
    `→ ${voiceOf(proof)}: run ${parseWorkflowRunId(dispatched)} checks ${input.sha.slice(0, 12)} on a clean runner`,
  );
}

/** The workflow run of this commit, waited for to its end; anything but green refuses. */
export async function requireGreenWorkflowRun(
  context: ReleaseContext,
  input: {
    repository: string;
    workflow: string;
    /** The stage this check speaks as in what it says. */
    voice: string;
    sha: string;
    /** Only runs of this trigger count (`push` for a run a pushed tag started). */
    event?: string;
    /** Only runs of this head branch count (the tag, for a run its push started). */
    branch?: string;
    watch?: (runId: number) => Promise<void>;
    /**
     * Wait for a run started a moment ago to be listed. Only the stage right after the start
     * waits; later the run either exists or the release was not proved.
     */
    awaitListing?: boolean;
    sleep?: (milliseconds: number) => Promise<void>;
  },
): Promise<void> {
  const query = {
    repository: input.repository,
    workflow: input.workflow,
    sha: input.sha,
    ...(input.event === undefined ? {} : { event: input.event }),
    ...(input.branch === undefined ? {} : { branch: input.branch }),
  };
  let run = await workflowRunOf(context, query);
  const listingWait = input.awaitListing === true ? CI_RUN_LISTING_WAIT_MS : 0;
  for (
    let waited = 0;
    run === null && waited < listingWait;
    waited += CI_RUN_LISTING_POLL_MS
  ) {
    await (input.sleep ?? Bun.sleep)(CI_RUN_LISTING_POLL_MS);
    run = await workflowRunOf(context, query);
  }
  if (run === null)
    throw new Error(
      `release-ci-evidence-missing: no ${input.workflow} run exists for ${input.sha.slice(0, 12)}${listingWait > 0 ? ` after ${listingWait / 1000} s` : ''}; run the release again to start one`,
    );
  if (!settled(run)) {
    const watch =
      input.watch ??
      ((runId: number) =>
        watchWorkflowRun({
          runId,
          cwd: context.root,
          repository: input.repository,
          execute: async (spec) =>
            await context.commands.capture(
              [spec.command, ...spec.args],
              spec.timeoutMs === undefined ? undefined : { timeoutMs: spec.timeoutMs },
            ),
        }));
    try {
      await watch(run.id);
    } catch (cause) {
      if (cause instanceof WorkflowWatchError && cause.runId === run.id) throw cause;
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new WorkflowWatchError(
        run.id,
        `release-ci-watch-failed: ${input.workflow} run ${run.id} of ${input.sha.slice(0, 12)} in ${input.repository}: ${detail}`,
        { cause },
      );
    }
  }
  const after = settled(run)
    ? run
    : await readWorkflowRun({
        repository: input.repository,
        runId: run.id,
        cwd: context.root,
        execute: async (spec) =>
          await context.commands.capture([spec.command, ...spec.args]),
      });
  if (!green(after))
    throw new Error(
      `release-ci-red: ${input.workflow} run ${after.id} of ${input.sha.slice(0, 12)} ended ${after.conclusion ?? (after.status || 'without a verdict')}; read it with gh run view ${after.id} --repo ${input.repository} --log-failed`,
    );
  context.say(
    `✓ ${input.voice}: run ${after.id} proved ${input.sha.slice(0, 12)} on a clean runner`,
  );
}

/** The workflow-run proof's start stage: its run is dispatched on the candidate branch. */
export async function workflowRunStartStage(
  context: ReleaseContext,
  input: {
    repository: string;
    proof: WorkflowRunProof;
    expectedSha?: string;
    branchPrefix?: string;
    git?: ReleaseGit;
  },
): Promise<void> {
  const candidate = await requireCandidate(
    input.git ?? checkoutGit(context.root),
    input.expectedSha,
  );
  await startWorkflowRun(context, {
    repository: input.repository,
    proof: input.proof,
    ref: candidateBranch(context.version, candidate.sha, input.branchPrefix),
    sha: candidate.sha,
  });
}

/** The workflow-run proof's settle stage: the release goes on only on green. */
export async function workflowRunSettleStage(
  context: ReleaseContext,
  input: {
    repository: string;
    proof: WorkflowRunProof;
    expectedSha?: string;
    git?: ReleaseGit;
    watch?: (runId: number) => Promise<void>;
    sleep?: (milliseconds: number) => Promise<void>;
  },
): Promise<void> {
  const candidate = await requireCandidate(
    input.git ?? checkoutGit(context.root),
    input.expectedSha,
  );
  await requireGreenWorkflowRun(context, {
    repository: input.repository,
    workflow: input.proof.workflow,
    voice: voiceOf(input.proof),
    sha: candidate.sha,
    awaitListing: true,
    ...(input.watch === undefined ? {} : { watch: input.watch }),
    ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
  });
}

/**
 * The node's proof of this exact tree: a receipt that still matches it, or the run of its command
 * that writes one. A receipt is bound to file content, so a check the operator ran before the
 * release counts, and any edit after it means running it again here.
 */
export async function nodeReceiptStage(
  context: ReleaseContext,
  proof: NodeReceiptProof,
): Promise<void> {
  const command = proof.command.join(' ');
  const before = await proof.receipt(context.root);
  if (before.status === 'fresh') {
    context.say(`✓ ${proof.stage}: ${command} already proved this exact tree`);
    return;
  }
  context.say(
    `→ ${proof.stage}: the receipt is ${before.status}${before.reason ? ` (${before.reason})` : ''}; running ${command}`,
  );
  const exitCode = await context.commands.terminal(proof.command);
  if (exitCode !== 0) throw new Error(`release-gates-red: ${command} exited ${exitCode}`);
  const after = await proof.receipt(context.root);
  if (after.status !== 'fresh')
    throw new Error(
      `release-gates-unrecorded: ${command} passed and left a ${after.status} receipt${after.reason ? ` (${after.reason})` : ''}; the tree changed while it ran`,
    );
  context.say(`✓ ${proof.stage}: ${command} proved this exact tree`);
}

/** The node's receipt for the tree as it stands; anything but fresh refuses by name. */
export async function requireFreshReceipt(
  context: ReleaseContext,
  proof: NodeReceiptProof,
): Promise<void> {
  const reading = await proof.receipt(context.root);
  if (reading.status !== 'fresh')
    throw new Error(
      `release-gates-stale: the tree changed after its gates (${reading.reason ?? reading.status}); run the release again to gate it`,
    );
}
