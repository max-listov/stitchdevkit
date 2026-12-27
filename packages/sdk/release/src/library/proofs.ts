import type { RunProgressSession } from '../../../src/run-progress.ts';
import { refusesRealNodeRoot } from '../../../src/run-progress-store.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import {
  findWorkflowRun,
  parseWorkflowRunId,
  readWorkflowRun,
  WORKFLOW_WATCH_TIMEOUT_MS,
  type WorkflowRun,
  WorkflowWatchError,
  watchWorkflowRun,
} from '../transports/workflow-run.ts';
import {
  buildWorkflowWaitLabel,
  openWorkflowWaitSession,
  resolveWorkflowWaitProject,
} from '../transports/workflow-run-progress.ts';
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
const CI_RETRY_POLL_MS = 5_000;
const MAX_WATCHED_ATTEMPTS = 5;
const RETRYABLE_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);

const settled = (run: WorkflowRun) => run.status === 'completed';
const green = (run: WorkflowRun) => settled(run) && run.conclusion === 'success';

/**
 * The required GitHub Actions trigger event for a workflow-run proof: explicit `proof.event`, or
 * `'push'` when no `start` stage dispatches it (the candidate branch push triggers the run).
 */
export function workflowProofEvent(proof: WorkflowRunProof): string | undefined {
  return proof.event ?? (proof.start === undefined ? 'push' : undefined);
}

/** The latest run of `workflow` for exactly this commit, asked through the stage's commands. */
export async function workflowRunOf(
  context: ReleaseContext,
  input: {
    repository: string;
    workflow: string;
    sha: string;
    event?: string;
    branch?: string;
    conclusion?: string;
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
async function startWorkflowRun(
  context: ReleaseContext,
  input: { repository: string; proof: WorkflowRunProof; ref: string; sha: string },
): Promise<void> {
  const { proof } = input;
  const event = workflowProofEvent(proof);
  const existing = await workflowRunOf(context, {
    repository: input.repository,
    workflow: proof.workflow,
    sha: input.sha,
    ...(event === undefined ? {} : { event }),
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

async function waitForRetryAttempt(input: {
  readRun: () => Promise<WorkflowRun>;
  attemptBefore: number;
  deadline: number;
  watchDeadline: number;
  maxSleepMs: number;
  retryPollMs: number;
  now: () => number;
  sleep: (milliseconds: number) => Promise<void>;
}): Promise<WorkflowRun | null> {
  let sleptTotal = 0;
  for (;;) {
    const remaining = Math.min(
      input.deadline - input.now(),
      input.maxSleepMs - sleptTotal,
    );
    if (remaining <= 0) return null;
    const step = Math.min(input.retryPollMs, remaining);
    await input.sleep(step);
    sleptTotal += step;
    if (input.now() >= input.watchDeadline) return null;
    let next: WorkflowRun;
    try {
      next = await input.readRun();
    } catch {
      // tolerates: transient forge API read error while polling for an automatic rerun within retryWaitMs.
      continue;
    }
    if ((next.runAttempt ?? 1) > input.attemptBefore) return next;
  }
}

function redWorkflowError(input: {
  workflow: string;
  repository: string;
  sha: string;
  run: WorkflowRun;
}): Error {
  const attemptNote =
    input.run.runAttempt !== undefined && input.run.runAttempt > 1
      ? ` (attempt ${input.run.runAttempt})`
      : '';
  return new Error(
    `release-ci-red: ${input.workflow} run ${input.run.id} of ${input.sha.slice(0, 12)} ended ${input.run.conclusion ?? (input.run.status || 'without a verdict')}${attemptNote}; read it with gh run view ${input.run.id} --repo ${input.repository} --log-failed`,
  );
}

async function openRequiredWorkflowWait(input: {
  readonly context: ReleaseContext;
  readonly repository: string;
  readonly workflow: string;
  readonly voice: string;
  readonly runId?: number;
  readonly project?: string;
  readonly progressRoot?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly watchDeadline: number;
  readonly now: () => number;
}): Promise<RunProgressSession | null> {
  if (input.progressRoot === undefined && refusesRealNodeRoot(input.environment)) {
    return null;
  }
  const project = await resolveWorkflowWaitProject({
    ...(input.project === undefined ? {} : { project: input.project }),
    cwd: input.context.root,
    repository: input.repository,
  });
  return await openWorkflowWaitSession({
    label: buildWorkflowWaitLabel({
      stage: input.voice,
      workflow: input.workflow,
      ...(input.runId === undefined ? {} : { runId: input.runId }),
    }),
    initialStep:
      input.runId === undefined
        ? `waiting for ${input.workflow} run to appear`
        : `${input.workflow} (watching)`,
    project,
    cwd: input.context.root,
    deadlineAt: new Date(input.watchDeadline),
    ...(input.progressRoot === undefined ? {} : { progressRoot: input.progressRoot }),
    ...(input.environment === undefined ? {} : { environment: input.environment }),
    now: input.now,
  });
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
    /** Only runs of this trigger count (`push` for a run a pushed tag or candidate branch started). */
    event?: string;
    /** Only runs of this head branch count (the tag or candidate branch). */
    branch?: string;
    /** Owning project id for node wait progress. */
    project?: string;
    /** Explicit progress store root for isolated tests. */
    progressRoot?: string;
    /** Environment used to resolve progress store and actor. */
    environment?: Readonly<Record<string, string | undefined>>;
    watch?: (runId: number) => Promise<void>;
    /** Maximum total watch duration across attempts before refusing, in milliseconds. */
    watchTimeoutMs?: number;
    /** Wait up to this duration after a failed attempt 1 for `run_attempt` on the same run id to advance. */
    retryWaitMs?: number;
    retryPollMs?: number;
    now?: () => number;
    /**
     * Wait for a run started a moment ago to be listed. Only the stage right after the start
     * waits; later the run either exists or the release was not proved.
     */
    awaitListing?: boolean;
    sleep?: (milliseconds: number) => Promise<void>;
  },
): Promise<void> {
  const sleep = input.sleep ?? Bun.sleep;
  const now = input.now ?? Date.now;
  const totalWatchBudgetMs = input.watchTimeoutMs ?? WORKFLOW_WATCH_TIMEOUT_MS;
  const watchDeadline = now() + totalWatchBudgetMs;
  const query = {
    repository: input.repository,
    workflow: input.workflow,
    sha: input.sha,
    ...(input.event === undefined ? {} : { event: input.event }),
    ...(input.branch === undefined ? {} : { branch: input.branch }),
  };
  let run = await workflowRunOf(context, query);
  const listingWait = input.awaitListing === true ? CI_RUN_LISTING_WAIT_MS : 0;
  const willWait =
    run === null
      ? listingWait > 0
      : !settled(run) || ((input.retryWaitMs ?? 0) > 0 && !green(run));
  const waitSession = willWait
    ? await openRequiredWorkflowWait({
        context,
        repository: input.repository,
        workflow: input.workflow,
        voice: input.voice,
        ...(run === null ? {} : { runId: run.id }),
        ...(input.project === undefined ? {} : { project: input.project }),
        ...(input.progressRoot === undefined ? {} : { progressRoot: input.progressRoot }),
        ...(input.environment === undefined ? {} : { environment: input.environment }),
        watchDeadline,
        now,
      })
    : null;
  let waitOutcome: 'passed' | 'failed' | 'expired' | 'aborted' = 'failed';
  let waitFailedStep: string | null = null;
  const watchBudgetError = (runId: number, cause?: unknown) => {
    waitOutcome = 'expired';
    return new WorkflowWatchError(
      runId,
      `release-ci-watch-failed: ${input.workflow} run ${runId} of ${input.sha.slice(0, 12)} in ${input.repository} exceeded watch budget of ${totalWatchBudgetMs} ms`,
      cause === undefined ? undefined : { cause },
    );
  };
  try {
    for (
      let waited = 0;
      run === null && waited < listingWait;
      waited += CI_RUN_LISTING_POLL_MS
    ) {
      await sleep(CI_RUN_LISTING_POLL_MS);
      run = await workflowRunOf(context, query);
    }
    if (run === null) {
      waitFailedStep = `waiting for ${input.workflow} run to appear`;
      throw new Error(
        `release-ci-evidence-missing: no ${input.workflow} run exists for ${input.sha.slice(0, 12)}${listingWait > 0 ? ` after ${listingWait / 1000} s` : ''}; run the release again to start one`,
      );
    }
    if (waitSession !== null) {
      await waitSession.setLabel(
        buildWorkflowWaitLabel({
          stage: input.voice,
          workflow: input.workflow,
          runId: run.id,
        }),
      );
    }
    const watchAttempt = async (runId: number): Promise<void> => {
      const remainingMs = watchDeadline - now();
      if (remainingMs <= 0) throw watchBudgetError(runId);
      if (input.watch !== undefined) {
        await input.watch(runId);
        return;
      }
      await watchWorkflowRun({
        runId,
        cwd: context.root,
        repository: input.repository,
        workflow: input.workflow,
        stage: input.voice,
        ...(input.project === undefined ? {} : { project: input.project }),
        timeoutMs: remainingMs,
        now,
        sleep,
        ...(waitSession === null
          ? {}
          : { progressSession: waitSession, report: context.say }),
        execute: async (spec) =>
          await context.commands.capture(
            [spec.command, ...spec.args],
            spec.timeoutMs === undefined ? undefined : { timeoutMs: spec.timeoutMs },
          ),
      });
    };
    const readRun = (runId: number) =>
      readWorkflowRun({
        repository: input.repository,
        runId,
        cwd: context.root,
        execute: async (spec) =>
          await context.commands.capture([spec.command, ...spec.args]),
      });
    const retryWaitMs = input.retryWaitMs ?? 0;
    const retryPollMs = input.retryPollMs ?? CI_RETRY_POLL_MS;
    let current = run;
    let watchedAttempts = 0;
    while (true) {
      let watchError: WorkflowWatchError | null = null;
      if (!settled(current)) {
        watchedAttempts += 1;
        try {
          await watchAttempt(current.id);
        } catch (cause) {
          if (cause instanceof TerminalCommandSignal) {
            waitOutcome = 'aborted';
            throw cause;
          }
          const wrapped =
            cause instanceof WorkflowWatchError && cause.runId === current.id
              ? cause
              : new WorkflowWatchError(
                  current.id,
                  `release-ci-watch-failed: ${input.workflow} run ${current.id} of ${input.sha.slice(0, 12)} in ${input.repository}: ${cause instanceof Error ? cause.message : String(cause)}`,
                  { cause },
                );
          if (retryWaitMs <= 0) throw wrapped;
          watchError = wrapped;
        }
        if (watchError !== null && now() >= watchDeadline) {
          throw watchBudgetError(current.id, watchError);
        }
        let latest: WorkflowRun;
        try {
          latest = await readRun(current.id);
        } catch (readError) {
          if (watchError !== null) throw watchError;
          throw readError;
        }
        if (green(latest)) {
          current = latest;
          break;
        }
        if (!settled(latest)) {
          if (
            (latest.runAttempt ?? 1) > (current.runAttempt ?? 1) &&
            watchedAttempts < MAX_WATCHED_ATTEMPTS
          ) {
            context.say(
              `→ ${input.voice}: run ${latest.id} entered attempt ${latest.runAttempt}; watching again`,
            );
            current = latest;
            continue;
          }
          if (watchError !== null) throw watchError;
          throw redWorkflowError({
            workflow: input.workflow,
            repository: input.repository,
            sha: input.sha,
            run: latest,
          });
        }
        current = latest;
      } else if (green(current)) {
        break;
      }
      const attempt = current.runAttempt ?? 1;
      const retryable =
        retryWaitMs > 0 &&
        attempt === 1 &&
        watchedAttempts < MAX_WATCHED_ATTEMPTS &&
        current.conclusion !== null &&
        RETRYABLE_CONCLUSIONS.has(current.conclusion);
      if (!retryable) {
        waitFailedStep = `${input.workflow} (${current.conclusion ?? current.status})`;
        throw redWorkflowError({
          workflow: input.workflow,
          repository: input.repository,
          sha: input.sha,
          run: current,
        });
      }
      const retryStart = now();
      const remainingBudgetMs = watchDeadline - retryStart;
      if (remainingBudgetMs <= 0) {
        throw watchBudgetError(current.id, watchError ?? undefined);
      }
      const retryWindowMs = Math.min(retryWaitMs, remainingBudgetMs);
      const retryDeadline = Math.min(retryStart + retryWaitMs, watchDeadline);
      context.say(
        `→ ${input.voice}: run ${current.id} attempt ${attempt} ended ${current.conclusion}; waiting up to ${Math.round(retryWindowMs / 1000)} s for an automatic retry`,
      );
      if (waitSession !== null) {
        await waitSession.updateSteps([
          {
            name: `${input.workflow} attempt ${attempt} ${current.conclusion}; waiting for retry`,
            wave: 1,
            status: 'running',
            startedAt: new Date(retryStart).toISOString(),
          },
        ]);
      }
      const retried = await waitForRetryAttempt({
        readRun: () => readRun(current.id),
        attemptBefore: attempt,
        deadline: retryDeadline,
        watchDeadline,
        maxSleepMs: retryWindowMs,
        retryPollMs,
        now,
        sleep,
      });
      if (now() >= watchDeadline) {
        throw watchBudgetError(current.id, watchError ?? undefined);
      }
      if (retried === null) {
        waitFailedStep = `${input.workflow} (${current.conclusion ?? current.status})`;
        throw redWorkflowError({
          workflow: input.workflow,
          repository: input.repository,
          sha: input.sha,
          run: current,
        });
      }
      if (green(retried)) {
        current = retried;
        break;
      }
      if (!settled(retried)) {
        context.say(
          `→ ${input.voice}: run ${retried.id} entered attempt ${retried.runAttempt}; watching again`,
        );
        current = retried;
        continue;
      }
      current = retried;
    }
    waitOutcome = 'passed';
    context.say(
      `✓ ${input.voice}: run ${current.id} proved ${input.sha.slice(0, 12)} on a clean runner`,
    );
  } finally {
    if (waitSession !== null) {
      await waitSession.finish(
        waitOutcome,
        waitOutcome === 'failed' ? waitFailedStep : null,
      );
    }
  }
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
    project?: string;
    progressRoot?: string;
    environment?: Readonly<Record<string, string | undefined>>;
    expectedSha?: string;
    branchPrefix?: string;
    git?: ReleaseGit;
    watch?: (runId: number) => Promise<void>;
    sleep?: (milliseconds: number) => Promise<void>;
    retryPollMs?: number;
    now?: () => number;
  },
): Promise<void> {
  const candidate = await requireCandidate(
    input.git ?? checkoutGit(context.root),
    input.expectedSha,
  );
  const event = workflowProofEvent(input.proof);
  const branch =
    input.proof.start === undefined
      ? candidateBranch(context.version, candidate.sha, input.branchPrefix)
      : undefined;
  await requireGreenWorkflowRun(context, {
    repository: input.repository,
    workflow: input.proof.workflow,
    voice: voiceOf(input.proof),
    sha: candidate.sha,
    ...(event === undefined ? {} : { event }),
    ...(branch === undefined ? {} : { branch }),
    ...(input.project === undefined ? {} : { project: input.project }),
    ...(input.progressRoot === undefined ? {} : { progressRoot: input.progressRoot }),
    ...(input.environment === undefined ? {} : { environment: input.environment }),
    ...(input.proof.watchTimeoutMs === undefined
      ? {}
      : { watchTimeoutMs: input.proof.watchTimeoutMs }),
    ...(input.proof.retryWaitMs === undefined
      ? {}
      : { retryWaitMs: input.proof.retryWaitMs }),
    ...(input.retryPollMs === undefined ? {} : { retryPollMs: input.retryPollMs }),
    ...(input.now === undefined ? {} : { now: input.now }),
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
