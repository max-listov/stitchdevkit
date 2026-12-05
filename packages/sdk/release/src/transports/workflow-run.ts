import { z } from 'zod';
import { overranCommandBound } from '../../../src/command-error.ts';
import {
  type CapturedCommand,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../engine/command.ts';
import { parseGhHttpStatus, TRANSIENT_GH_STATUSES } from '../foreign-text/gh.ts';
import { isValidGithubRepositorySlug } from '../npm/contracts.ts';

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
    ...(parsed.data.run_attempt === undefined
      ? {}
      : { runAttempt: parsed.data.run_attempt }),
  };
}

/**
 * Watch one GitHub Actions workflow run until `status === 'completed'` via REST polling
 * (`gh api repos/<repo>/actions/runs/<runId>`), keeping every poll within `STAGE_OUTPUT_MAX_BYTES`.
 * Retries transient HTTP/timeout errors and pre-first-success `HTTP 404` (post-dispatch eventual
 * consistency) up to `attempts`; fails closed on `404` once the run has been observed.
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
  let consecutiveTransientFailures = 0;

  const remainingBudgetMs = (): number =>
    Math.floor(Math.min(deadline - now(), totalTimeoutMs - sleptTotal));

  const timeoutError = (cause?: unknown): WorkflowWatchError =>
    watchError(
      `GitHub Actions watch timed out for run ${input.runId}${repoSuffix} after ${totalTimeoutMs} ms`,
      cause,
    );

  const sleepBounded = async (delayMs: number, remainingMs: number): Promise<void> => {
    const step = Math.floor(Math.min(delayMs, remainingMs));
    try {
      await sleep(step);
    } catch (cause) {
      throw watchError(
        `GitHub Actions watch failed for run ${input.runId}${repoSuffix}: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      );
    }
    sleptTotal += step;
  };

  while (true) {
    const remaining = remainingBudgetMs();
    if (remaining <= 0) throw timeoutError();
    const pollTimeoutMs = Math.min(STAGE_QUERY_TIMEOUT_MS, remaining);

    let result: CapturedCommand;
    try {
      result = await execute({
        command: input.gh ?? 'gh',
        args,
        cwd: input.cwd,
        descendants: 'terminate-after-leader',
        timeoutMs: pollTimeoutMs,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
    } catch (cause) {
      if (overranCommandBound(cause, 'timeout')) {
        const remainingAfter = remainingBudgetMs();
        if (remainingAfter <= 0) throw timeoutError(cause);
        consecutiveTransientFailures += 1;
        if (consecutiveTransientFailures >= attempts)
          throw watchError(
            `GitHub Actions watch exhausted for existing run ${input.runId}${repoSuffix}`,
            cause,
          );
        await sleepBounded(backoffMs * consecutiveTransientFailures, remainingAfter);
        continue;
      }
      throw watchError(
        `GitHub Actions watch failed for run ${input.runId}${repoSuffix}: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      );
    }

    if (result.exitCode !== 0) {
      const status = parseGhHttpStatus(`${result.stdout}\n${result.stderr}`);
      const earlyNotFound = status === 404 && !seenRun;
      if (status === null || (!TRANSIENT_GH_STATUSES.has(status) && !earlyNotFound))
        throw watchError(
          `GitHub Actions run ${input.runId} failed${repoSuffix}: ${result.stderr || result.stdout}`,
        );
      consecutiveTransientFailures += 1;
      if (consecutiveTransientFailures >= attempts)
        throw watchError(
          earlyNotFound
            ? `GitHub Actions run ${input.runId} not found${repoSuffix} after ${attempts} attempt(s): ${result.stderr || result.stdout}`
            : `GitHub Actions watch exhausted for existing run ${input.runId}${repoSuffix}`,
        );
      const remainingAfter = remainingBudgetMs();
      if (remainingAfter <= 0) throw timeoutError();
      await sleepBounded(backoffMs * consecutiveTransientFailures, remainingAfter);
      continue;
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
    consecutiveTransientFailures = 0;

    if (run.status === 'completed') {
      if (run.conclusion === 'success') return;
      throw watchError(
        `GitHub Actions run ${input.runId} failed${repoSuffix}: conclusion ${run.conclusion ?? 'without a verdict'}`,
      );
    }

    const remainingAfter = remainingBudgetMs();
    if (remainingAfter <= 0) throw timeoutError();
    await sleepBounded(pollMs, remainingAfter);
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
  status: z.string().min(1),
  conclusion: z.string().nullable(),
  run_attempt: z.number().int().positive().optional(),
});

const WorkflowRunsPageSchema = z.looseObject({
  total_count: z.number().int().nonnegative(),
  workflow_runs: z.array(
    z.looseObject({
      id: z.number().int().positive(),
      head_sha: z.string(),
      head_branch: z.string().nullable().optional(),
      event: z.string().optional(),
      run_attempt: z.number().int().positive().optional(),
      status: z.string(),
      conclusion: z.string().nullable(),
    }),
  ),
});

/** A workflow run as GitHub lists it: `status` is `completed` once it has a `conclusion`. */
export type WorkflowRun = {
  id: number;
  status: string;
  conclusion: string | null;
  runAttempt?: number;
};

const WORKFLOW_RUNS_PER_PAGE = 100;
const WORKFLOW_RUNS_MAX_PAGES = 100;
const WORKFLOW_RUNS_DRIFT_RETRIES = 3;

type WorkflowRunsPage = z.infer<typeof WorkflowRunsPageSchema>;
type WorkflowRunCandidate = WorkflowRunsPage['workflow_runs'][number];

interface FindWorkflowRunInput {
  repository: string;
  workflow: string;
  sha: string;
  cwd: string;
  event?: string;
  branch?: string;
  conclusion?: string;
  gh?: string;
  execute?: StageCapture;
}

async function queryWorkflowRunsPage(
  input: FindWorkflowRunInput,
  options: { page: number; includeHeadSha: boolean },
): Promise<WorkflowRunsPage> {
  const params = new URLSearchParams({
    per_page: String(WORKFLOW_RUNS_PER_PAGE),
    page: String(options.page),
  });
  if (options.includeHeadSha) params.set('head_sha', input.sha);
  if (input.event !== undefined) params.set('event', input.event);
  if (input.branch !== undefined) params.set('branch', input.branch);
  const args = [
    'api',
    `repos/${input.repository}/actions/workflows/${encodeURIComponent(input.workflow)}/runs?${params.toString()}`,
  ];
  const listed = await (input.execute ?? runStageCommand)({
    command: input.gh ?? 'gh',
    args,
    cwd: input.cwd,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
  });
  if (listed.exitCode !== 0)
    throw new Error(
      `${input.gh ?? 'gh'} ${args.join(' ')} exited ${listed.exitCode}: ${listed.stderr || listed.stdout}`,
    );
  let raw: unknown;
  try {
    raw = JSON.parse(listed.stdout);
  } catch (cause) {
    throw new Error(
      `GitHub Actions workflow runs for ${input.workflow} in ${input.repository} (page ${options.page}) returned invalid JSON`,
      { cause },
    );
  }
  const parsed = WorkflowRunsPageSchema.safeParse(raw);
  if (!parsed.success)
    throw new Error(
      `GitHub Actions workflow runs for ${input.workflow} in ${input.repository} (page ${options.page}) returned an invalid payload: ${parsed.error.message}`,
    );
  return parsed.data;
}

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
  execute?: StageCapture;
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
  const response = await (input.execute ?? runStageCommand)({
    command: input.gh ?? 'gh',
    args,
    cwd: input.cwd,
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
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
