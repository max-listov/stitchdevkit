import { z } from 'zod';
import { overranCommandBound } from '../../../src/command-error.ts';
import type { RunProgressSession } from '../../../src/run-progress.ts';
import { refusesRealNodeRoot } from '../../../src/run-progress-store.ts';
import { TerminalCommandSignal } from '../../../src/terminal-command.ts';
import {
  type CapturedCommand,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../engine/command.ts';
import { isRetryableGhFailure, parseGhHttpStatus } from '../foreign-text/gh.ts';
import { isValidGithubRepositorySlug } from '../npm/contracts.ts';
import { askIdempotentGh } from './gh-idempotent.ts';
import {
  buildWorkflowWaitLabel,
  formatWorkflowRunProgressLine,
  mapWorkflowRunProgress,
  openWorkflowWaitSession,
  readWorkflowRunJobs,
  resolveWorkflowWaitProject,
  type WorkflowRunJob,
  type WorkflowRunProgress,
} from './workflow-run-progress.ts';
import {
  type FindWorkflowRunInput,
  queryWorkflowRunsPage,
  runReadOnlyGhApi,
  WORKFLOW_RUNS_PER_PAGE,
  type WorkflowRunCandidate,
} from './workflow-run-query.ts';

/**
 * One GitHub Actions run, as a release asks about it: started by a dispatch whose answer names it,
 * found among a workflow's runs by the exact commit it ran on, watched to its end, and read back
 * by its exact run id.
 */

/**
 * How long one watch of a workflow run may last. A run is bounded by its own jobs' timeouts
 * (multi-package release trains and full cross-platform suites can exceed an hour including runner
 * queue time), so the default watch budget is 90 minutes and callers may override `timeoutMs`.
 */
export const WORKFLOW_WATCH_TIMEOUT_MS = 90 * 60_000;

const WORKFLOW_WATCH_POLL_MS = 10_000;

/** Raised when watching a workflow run fails, carrying the run id as typed state. */
export class WorkflowWatchError extends Error {
  readonly runId: number;

  constructor(runId: number, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WorkflowWatchError';
    this.runId = runId;
  }
}

function parseWorkflowRunPayload(
  stdout: string,
  runId: number,
  repository?: string,
): WorkflowRun {
  const repoSuffix = repository === undefined ? '' : ` in ${repository}`;
  let raw: unknown;
  try {
    raw = JSON.parse(stdout);
  } catch (cause) {
    throw new Error(`GitHub Actions run ${runId}${repoSuffix} returned invalid JSON`, {
      cause,
    });
  }
  const parsed = WorkflowRunRecordSchema.safeParse(raw);
  if (!parsed.success)
    throw new Error(
      `GitHub Actions run ${runId}${repoSuffix} returned an invalid run record: ${parsed.error.message}`,
    );
  if (parsed.data.id !== runId)
    throw new Error(
      `GitHub Actions run lookup for ${runId}${repoSuffix} returned mismatched run ${parsed.data.id}`,
    );
  return {
    id: parsed.data.id,
    status: parsed.data.status,
    conclusion: parsed.data.conclusion,
    ...(parsed.data.name === undefined ? {} : { name: parsed.data.name }),
    ...(parsed.data.run_attempt === undefined
      ? {}
      : { runAttempt: parsed.data.run_attempt }),
  };
}

interface WatchProgressState {
  readonly session: RunProgressSession | null;
  readonly ownsSession: boolean;
  readonly observeJobs: boolean;
  label: string;
  lastJobs: WorkflowRunJob[] | null;
  lastLine: string | null;
  lastFailedStep: string | null;
}

async function openWatchProgressState(input: {
  readonly runId: number;
  readonly cwd: string;
  readonly repository?: string;
  readonly label?: string;
  readonly workflow?: string;
  readonly stage?: string;
  readonly project?: string;
  readonly progressRoot?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly progressSession?: RunProgressSession;
  readonly onProgress?: (progress: WorkflowRunProgress) => void;
  readonly report?: (line: string) => void;
  readonly now: () => number;
  readonly deadline: number;
}): Promise<WatchProgressState> {
  const label = buildWorkflowWaitLabel({
    ...(input.label === undefined ? {} : { label: input.label }),
    ...(input.stage === undefined ? {} : { stage: input.stage }),
    ...(input.workflow === undefined ? {} : { workflow: input.workflow }),
    runId: input.runId,
  });
  if (input.progressSession !== undefined) {
    await input.progressSession.setLabel(label);
    return {
      session: input.progressSession,
      ownsSession: false,
      observeJobs:
        input.progressSession.id !== null ||
        input.onProgress !== undefined ||
        input.report !== undefined,
      label,
      lastJobs: null,
      lastLine: null,
      lastFailedStep: null,
    };
  }
  const canOpen =
    input.progressRoot !== undefined || !refusesRealNodeRoot(input.environment);
  let session: RunProgressSession | null = null;
  if (canOpen) {
    const project = await resolveWorkflowWaitProject({
      ...(input.project === undefined ? {} : { project: input.project }),
      cwd: input.cwd,
      ...(input.repository === undefined ? {} : { repository: input.repository }),
    });
    session = await openWorkflowWaitSession({
      label,
      initialStep: `${input.workflow ?? `run #${input.runId}`} (watching)`,
      project,
      cwd: input.cwd,
      deadlineAt: new Date(input.deadline),
      ...(input.progressRoot === undefined ? {} : { progressRoot: input.progressRoot }),
      ...(input.environment === undefined ? {} : { environment: input.environment }),
      now: input.now,
    });
  }
  return {
    session,
    ownsSession: session !== null,
    observeJobs:
      (session !== null && session.id !== null) ||
      input.onProgress !== undefined ||
      input.report !== undefined,
    label,
    lastJobs: null,
    lastLine: null,
    lastFailedStep: null,
  };
}

async function publishWorkflowPollProgress(
  state: WatchProgressState,
  input: {
    readonly run: WorkflowRun;
    readonly cwd: string;
    readonly repository?: string;
    readonly gh?: string;
    readonly label?: string;
    readonly workflow?: string;
    readonly stage?: string;
    readonly execute: StageCapture;
    readonly remainingMs: () => number;
    readonly now: () => number;
    readonly onProgress?: (progress: WorkflowRunProgress) => void;
    readonly report?: (line: string) => void;
  },
): Promise<WorkflowRunProgress | null> {
  if (!state.observeJobs) return null;
  const { run } = input;
  if (
    input.label === undefined &&
    input.workflow === undefined &&
    run.name !== undefined
  ) {
    const nextLabel = buildWorkflowWaitLabel({
      ...(input.stage === undefined ? {} : { stage: input.stage }),
      workflowName: run.name,
      runId: run.id,
    });
    if (nextLabel !== state.label) {
      state.label = nextLabel;
      await state.session?.setLabel(nextLabel);
    }
  }
  const fetched = await readWorkflowRunJobs({
    runId: run.id,
    cwd: input.cwd,
    ...(input.repository === undefined ? {} : { repository: input.repository }),
    ...(input.gh === undefined ? {} : { gh: input.gh }),
    execute: input.execute,
    remainingMs: input.remainingMs,
  });
  if (fetched !== null) state.lastJobs = fetched;
  const mapped = mapWorkflowRunProgress({
    run,
    jobs: state.lastJobs,
    ...(input.workflow === undefined ? {} : { workflow: input.workflow }),
    ...(input.stage === undefined ? {} : { stage: input.stage }),
    nowInstant: new Date(input.now()).toISOString(),
  });
  await state.session?.updateSteps(mapped.steps);
  if (mapped.progress.failedJobs[0] !== undefined) {
    state.lastFailedStep = mapped.progress.failedJobs[0];
  }
  input.onProgress?.(mapped.progress);
  if (input.report !== undefined) {
    const line = formatWorkflowRunProgressLine(state.label, mapped.progress);
    if (line !== state.lastLine) {
      state.lastLine = line;
      input.report(line);
    }
  }
  return mapped.progress;
}

/**
 * Watch one GitHub Actions workflow run until `status === 'completed'` via REST polling
 * (`gh api repos/<repo>/actions/runs/<runId>`), keeping every poll within `STAGE_OUTPUT_MAX_BYTES`.
 * Publishes live job progress into `run-progress/.waits/` (`kind: 'wait'`, taking no queue place)
 * whenever observation is active. Retries transient HTTP/transport/timeout errors and
 * pre-first-success `HTTP 404` (post-dispatch eventual consistency) up to `attempts`; fails closed
 * on `404` once the run has been observed.
 */
export async function watchWorkflowRun(input: {
  runId: number;
  cwd: string;
  repository?: string;
  gh?: string;
  timeoutMs?: number;
  pollMs?: number;
  attempts?: number;
  backoffMs?: number;
  now?: () => number;
  execute?: StageCapture;
  sleep?: (milliseconds: number) => Promise<void>;
  /** Optional label override for the live `kind: 'wait'` progress record. */
  label?: string;
  /** Workflow filename (e.g. `ci.yml`) shown alongside the run id in wait progress. */
  workflow?: string;
  /** Release stage name (e.g. `evidence`, `npm`) shown in wait progress. */
  stage?: string;
  /** Owning project id for node wait progress; falls back to `.passport.json` or repository name. */
  project?: string;
  /** Explicit progress store root for isolated tests. */
  progressRoot?: string;
  /** Environment used to resolve the progress store and actor. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Optional cancellation signal; settles an owned wait session as `aborted`. */
  signal?: AbortSignal;
  /** Optional live progress callback invoked after each observed poll. */
  onProgress?: (progress: WorkflowRunProgress) => void;
  /** Optional line sink for deduplicated job-progress updates. */
  report?: (line: string) => void;
  /** Optional caller-owned wait session shared across listing, watch and retry phases. */
  progressSession?: RunProgressSession;
}): Promise<void> {
  const repoSuffix = input.repository === undefined ? '' : ` in ${input.repository}`;
  const watchError = (message: string, cause?: unknown): WorkflowWatchError =>
    new WorkflowWatchError(
      input.runId,
      message,
      cause === undefined ? undefined : { cause },
    );
  const invalidInput = (reason: string): WorkflowWatchError =>
    watchError(
      `GitHub Actions watch failed for run ${input.runId}${repoSuffix}: ${reason}`,
    );
  if (!Number.isSafeInteger(input.runId) || input.runId <= 0)
    throw invalidInput(`invalid run id ${input.runId}`);
  if (input.repository !== undefined && !isValidGithubRepositorySlug(input.repository))
    throw invalidInput(`invalid repository ${input.repository}`);
  const totalTimeoutMs = input.timeoutMs ?? WORKFLOW_WATCH_TIMEOUT_MS;
  if (!Number.isFinite(totalTimeoutMs) || totalTimeoutMs < 1)
    throw invalidInput('timeoutMs must be a finite number >= 1');
  const pollMs = input.pollMs ?? WORKFLOW_WATCH_POLL_MS;
  if (!Number.isFinite(pollMs) || pollMs < 0)
    throw invalidInput('pollMs must be a non-negative finite number');
  const attempts = input.attempts ?? 4;
  if (!Number.isSafeInteger(attempts) || attempts < 1)
    throw invalidInput('attempts must be a positive integer');
  const backoffMs = input.backoffMs ?? 1_000;
  if (!Number.isFinite(backoffMs) || backoffMs < 0)
    throw invalidInput('backoffMs must be a non-negative finite number');

  const execute = input.execute ?? runStageCommand;
  const sleep = input.sleep ?? Bun.sleep;
  const now = input.now ?? (() => Date.now());
  const args = [
    'api',
    `repos/${input.repository ?? '{owner}/{repo}'}/actions/runs/${input.runId}`,
  ];
  const deadline = now() + totalTimeoutMs;
  let sleptTotal = 0;
  let seenRun = false;
  let outcome: 'passed' | 'failed' | 'expired' | 'aborted' = 'failed';
  let failureStep: string | null = null;

  const remainingBudgetMs = (): number =>
    Math.floor(Math.min(deadline - now(), totalTimeoutMs - sleptTotal));

  const timeoutError = (cause?: unknown): WorkflowWatchError => {
    outcome = 'expired';
    return watchError(
      `GitHub Actions watch timed out for run ${input.runId}${repoSuffix} after ${totalTimeoutMs} ms`,
      cause,
    );
  };

  const abortedError = (cause?: unknown): WorkflowWatchError => {
    outcome = 'aborted';
    return watchError(
      `GitHub Actions watch aborted for run ${input.runId}${repoSuffix}`,
      cause,
    );
  };

  const progress = await openWatchProgressState({
    runId: input.runId,
    cwd: input.cwd,
    ...(input.repository === undefined ? {} : { repository: input.repository }),
    ...(input.label === undefined ? {} : { label: input.label }),
    ...(input.workflow === undefined ? {} : { workflow: input.workflow }),
    ...(input.stage === undefined ? {} : { stage: input.stage }),
    ...(input.project === undefined ? {} : { project: input.project }),
    ...(input.progressRoot === undefined ? {} : { progressRoot: input.progressRoot }),
    ...(input.environment === undefined ? {} : { environment: input.environment }),
    ...(input.progressSession === undefined
      ? {}
      : { progressSession: input.progressSession }),
    ...(input.onProgress === undefined ? {} : { onProgress: input.onProgress }),
    ...(input.report === undefined ? {} : { report: input.report }),
    now,
    deadline,
  });

  const sleepBounded = async (delayMs: number, remainingMs: number): Promise<void> => {
    if (input.signal?.aborted) throw abortedError(input.signal.reason);
    const step = Math.floor(Math.min(delayMs, remainingMs));
    try {
      await sleep(step);
    } catch (cause) {
      if (input.signal?.aborted || cause instanceof TerminalCommandSignal) {
        outcome = 'aborted';
      }
      throw watchError(
        `GitHub Actions watch failed for run ${input.runId}${repoSuffix}: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      );
    }
    sleptTotal += step;
    if (input.signal?.aborted) throw abortedError(input.signal.reason);
  };

  /* A pause between attempts is spent from the watch's own budget, and none outlives it. */
  const budgetedSleep = async (delayMs: number): Promise<void> => {
    const remaining = remainingBudgetMs();
    if (remaining <= 0) throw timeoutError();
    await sleepBounded(delayMs, remaining);
  };

  try {
    while (true) {
      if (input.signal?.aborted) throw abortedError(input.signal.reason);
      let result: CapturedCommand;
      try {
        result = await askIdempotentGh({
          attempts,
          backoffMs,
          sleep: budgetedSleep,
          ask: async () => {
            if (input.signal?.aborted) throw abortedError(input.signal.reason);
            const remaining = remainingBudgetMs();
            if (remaining <= 0) throw timeoutError();
            return await execute({
              command: input.gh ?? 'gh',
              args,
              cwd: input.cwd,
              descendants: 'terminate-after-leader',
              timeoutMs: Math.min(STAGE_QUERY_TIMEOUT_MS, remaining),
              output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
            });
          },
          /* Right after a dispatch the run may not be readable yet; once it was, a 404 is final. */
          alsoRetry: (answer) =>
            !seenRun && parseGhHttpStatus(`${answer.stdout}\n${answer.stderr}`) === 404,
        });
      } catch (cause) {
        if (cause instanceof TerminalCommandSignal || input.signal?.aborted) {
          outcome = 'aborted';
        }
        if (cause instanceof WorkflowWatchError) throw cause;
        if (overranCommandBound(cause, 'timeout'))
          throw remainingBudgetMs() <= 0
            ? timeoutError(cause)
            : watchError(
                `GitHub Actions watch exhausted for existing run ${input.runId}${repoSuffix}`,
                cause,
              );
        throw watchError(
          `GitHub Actions watch failed for run ${input.runId}${repoSuffix}: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        );
      }

      if (result.exitCode !== 0) {
        const diagnostic = `${result.stdout}\n${result.stderr}`;
        const earlyNotFound = parseGhHttpStatus(diagnostic) === 404 && !seenRun;
        const detail = result.stderr || result.stdout;
        if (!earlyNotFound && !isRetryableGhFailure(diagnostic))
          throw watchError(
            `GitHub Actions run ${input.runId} failed${repoSuffix}: ${detail}`,
          );
        throw watchError(
          earlyNotFound
            ? `GitHub Actions run ${input.runId} not found${repoSuffix} after ${attempts} attempt(s): ${detail}`
            : `GitHub Actions watch exhausted for existing run ${input.runId}${repoSuffix}${detail ? `: ${detail}` : ''}`,
        );
      }

      let run: WorkflowRun;
      try {
        run = parseWorkflowRunPayload(result.stdout, input.runId, input.repository);
      } catch (cause) {
        throw watchError(
          `GitHub Actions watch failed for run ${input.runId}${repoSuffix}: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        );
      }
      seenRun = true;

      const snapshot = await publishWorkflowPollProgress(progress, {
        run,
        cwd: input.cwd,
        ...(input.repository === undefined ? {} : { repository: input.repository }),
        ...(input.gh === undefined ? {} : { gh: input.gh }),
        ...(input.label === undefined ? {} : { label: input.label }),
        ...(input.workflow === undefined ? {} : { workflow: input.workflow }),
        ...(input.stage === undefined ? {} : { stage: input.stage }),
        execute,
        remainingMs: remainingBudgetMs,
        now,
        ...(input.onProgress === undefined ? {} : { onProgress: input.onProgress }),
        ...(input.report === undefined ? {} : { report: input.report }),
      });

      if (run.status === 'completed') {
        if (run.conclusion === 'success') {
          outcome = 'passed';
          return;
        }
        failureStep =
          snapshot?.failedJobs[0] ??
          progress.lastFailedStep ??
          `${input.workflow ?? run.name ?? `run #${run.id}`} (${run.conclusion ?? 'failed'})`;
        throw watchError(
          `GitHub Actions run ${input.runId} failed${repoSuffix}: conclusion ${run.conclusion ?? 'without a verdict'}`,
        );
      }

      const remainingAfter = remainingBudgetMs();
      if (remainingAfter <= 0) throw timeoutError();
      await sleepBounded(pollMs, remainingAfter);
    }
  } finally {
    if (progress.ownsSession && progress.session !== null) {
      await progress.session.finish(
        outcome,
        outcome === 'failed' ? (failureStep ?? progress.lastFailedStep) : null,
      );
    }
  }
}

/** The run a `gh workflow run` dispatch created, read from the URL in its answer. */
export function parseWorkflowRunId(output: string): number {
  for (const token of output.split(/\s+/)) {
    let url: URL;
    try {
      url = new URL(token);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || url.hostname !== 'github.com') continue;
    const segments = url.pathname.split('/').filter(Boolean);
    const actionsIndex = segments.indexOf('actions');
    if (actionsIndex < 0 || segments[actionsIndex + 1] !== 'runs') continue;
    const runId = Number(segments[actionsIndex + 2]);
    if (Number.isSafeInteger(runId) && runId > 0) return runId;
  }
  throw new Error('GitHub Actions dispatch did not return a workflow run URL');
}

const WorkflowRunRecordSchema = z.looseObject({
  id: z.number().int().positive(),
  name: z.string().min(1).optional(),
  status: z.string().min(1),
  conclusion: z.string().nullable(),
  run_attempt: z.number().int().positive().optional(),
});

/** A workflow run as GitHub lists it: `status` is `completed` once it has a `conclusion`. */
export type WorkflowRun = {
  id: number;
  name?: string;
  status: string;
  conclusion: string | null;
  runAttempt?: number;
};

const WORKFLOW_RUNS_MAX_PAGES = 100;
const WORKFLOW_RUNS_DRIFT_RETRIES = 3;

function matchesWorkflowRunCandidate(
  candidate: WorkflowRunCandidate,
  input: FindWorkflowRunInput,
): boolean {
  return (
    candidate.head_sha === input.sha &&
    (input.branch === undefined || candidate.head_branch === input.branch) &&
    (input.event === undefined || candidate.event === input.event) &&
    (input.conclusion === undefined ||
      (candidate.status === 'completed' && candidate.conclusion === input.conclusion))
  );
}

function toWorkflowRun(candidate: WorkflowRunCandidate): WorkflowRun {
  return {
    id: candidate.id,
    status: candidate.status,
    conclusion: candidate.conclusion,
    ...(candidate.run_attempt === undefined ? {} : { runAttempt: candidate.run_attempt }),
  };
}

/**
 * Read one workflow run by its exact id from the declared repository. Used after watching a run
 * so a newer run of the same commit cannot overwrite the verdict of the run that was watched.
 */
export async function readWorkflowRun(input: {
  repository: string;
  runId: number;
  cwd: string;
  gh?: string;
  attempts?: number;
  backoffMs?: number;
  execute?: StageCapture;
  sleep?: (milliseconds: number) => Promise<void>;
}): Promise<WorkflowRun> {
  if (!Number.isSafeInteger(input.runId) || input.runId <= 0) {
    throw new Error(
      `GitHub Actions run lookup failed for invalid run id ${input.runId} in ${input.repository}`,
    );
  }
  if (!isValidGithubRepositorySlug(input.repository)) {
    throw new Error(
      `GitHub Actions run lookup for ${input.runId} refused invalid repository ${input.repository}`,
    );
  }
  const args = ['api', `repos/${input.repository}/actions/runs/${input.runId}`];
  const response = await runReadOnlyGhApi({
    ...(input.gh === undefined ? {} : { command: input.gh }),
    args,
    cwd: input.cwd,
    ...(input.execute === undefined ? {} : { execute: input.execute }),
    ...(input.attempts === undefined ? {} : { attempts: input.attempts }),
    ...(input.backoffMs === undefined ? {} : { backoffMs: input.backoffMs }),
    ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
  });
  if (response.exitCode !== 0)
    throw new Error(
      `${input.gh ?? 'gh'} ${args.join(' ')} exited ${response.exitCode}: ${response.stderr || response.stdout}`,
    );
  return parseWorkflowRunPayload(response.stdout, input.runId, input.repository);
}

/**
 * The latest run of `workflow` for exactly the commit `sha`, or `null` when it has none.
 *
 * Queries GitHub Actions REST API with `head_sha` (plus `event` and `branch` when named) and
 * enforces strict client-side matching on `head_sha`, `head_branch`, `event`, and `conclusion`.
 * When `total_count` grows mid-pagination (new runs created concurrently), pagination restarts
 * from page 1 within a bounded retry budget before refusing fail-closed on genuine truncation.
 * If the `head_sha` scan finds nothing and `conclusion` is omitted (so `queued`/`in_progress`
 * runs are eligible), one single-page fallback (`page=1` without `head_sha`) checks newly
 * dispatched in-progress runs that GitHub's `head_sha` index can omit without scanning history.
 */
export async function findWorkflowRun(
  input: FindWorkflowRunInput,
): Promise<WorkflowRun | null> {
  const seenIds = new Set<number>();
  let initialTotalCount: number | null = null;
  let driftRetries = 0;
  let primaryCompleted = false;

  for (let page = 1; page <= WORKFLOW_RUNS_MAX_PAGES; page += 1) {
    const { total_count: totalCount, workflow_runs: runs } = await queryWorkflowRunsPage(
      input,
      { page, includeHeadSha: true },
    );
    if (totalCount === 0 && runs.length === 0) {
      primaryCompleted = true;
      break;
    }
    if (initialTotalCount === null) initialTotalCount = totalCount;

    let added = 0;
    for (const candidate of runs) {
      if (!seenIds.has(candidate.id)) {
        seenIds.add(candidate.id);
        added += 1;
      }
      if (matchesWorkflowRunCandidate(candidate, input)) {
        return toWorkflowRun(candidate);
      }
    }

    if (totalCount > initialTotalCount) {
      if (driftRetries < WORKFLOW_RUNS_DRIFT_RETRIES) {
        driftRetries += 1;
        seenIds.clear();
        initialTotalCount = null;
        page = 0;
        continue;
      }
      throw new Error(
        `GitHub Actions workflow runs for ${input.workflow} in ${input.repository} shifted total_count (${initialTotalCount} -> ${totalCount}) across ${WORKFLOW_RUNS_DRIFT_RETRIES} restart(s)`,
      );
    }

    if (runs.length === 0) {
      if (seenIds.size >= totalCount) {
        primaryCompleted = true;
        break;
      }
      throw new Error(
        `GitHub Actions workflow runs for ${input.workflow} in ${input.repository} returned an empty page ${page} after ${seenIds.size} of ${totalCount} run(s)`,
      );
    }
    if (added === 0)
      throw new Error(
        `GitHub Actions workflow runs for ${input.workflow} in ${input.repository} did not advance on page ${page} (${seenIds.size} seen, total_count ${totalCount})`,
      );
    if (runs.length < WORKFLOW_RUNS_PER_PAGE) {
      if (seenIds.size >= totalCount) {
        primaryCompleted = true;
        break;
      }
      throw new Error(
        `GitHub Actions workflow runs for ${input.workflow} in ${input.repository} truncated on page ${page}: saw ${seenIds.size} of ${totalCount} run(s)`,
      );
    }
  }

  if (!primaryCompleted) {
    throw new Error(
      `GitHub Actions workflow runs for ${input.workflow} in ${input.repository} exceeded ${WORKFLOW_RUNS_MAX_PAGES} pages without completing`,
    );
  }

  if (input.conclusion === undefined) {
    const fallback = await queryWorkflowRunsPage(input, {
      page: 1,
      includeHeadSha: false,
    });
    for (const candidate of fallback.workflow_runs) {
      if (matchesWorkflowRunCandidate(candidate, input)) {
        return toWorkflowRun(candidate);
      }
    }
  }

  return null;
}
