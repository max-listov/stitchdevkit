import { z } from 'zod';
import {
  type CapturedCommand,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../engine/command.ts';
import { parseGhHttpStatus, TRANSIENT_GH_STATUSES } from '../foreign-text/gh.ts';

/**
 * One GitHub Actions run, as a release asks about it: started by a dispatch whose answer names it,
 * found among a workflow's runs by the exact commit it ran on, watched to its end, and read back
 * by its exact run id.
 */

/**
 * How long one watch of a workflow run may last. A run is bounded by its own jobs' timeouts (a
 * publication job takes up to 45 minutes after its release job's 5), so the watch is given an hour;
 * a query's limit would end it while the run is still going: the clean-runner check of 0.298.0
 * took two minutes and its watch was cut at 61 s (`command-timeout-exceeded`).
 */
export const WORKFLOW_WATCH_TIMEOUT_MS = 60 * 60_000;

/** Raised when watching a workflow run fails, carrying the run id as typed state. */
export class WorkflowWatchError extends Error {
  readonly runId: number;

  constructor(runId: number, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'WorkflowWatchError';
    this.runId = runId;
  }
}

/**
 * `repository` names the run's repository (`gh --repo`); without it `gh` takes the repository of
 * `cwd`'s remote, which is what a checkout watching its own run means.
 */
export async function watchWorkflowRun(input: {
  runId: number;
  cwd: string;
  repository?: string;
  gh?: string;
  timeoutMs?: number;
  attempts?: number;
  backoffMs?: number;
  execute?: StageCapture;
  sleep?: (milliseconds: number) => Promise<void>;
}): Promise<void> {
  const execute = input.execute ?? runStageCommand;
  const attempts = input.attempts ?? 4;
  const backoffMs = input.backoffMs ?? 1_000;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    let result: CapturedCommand;
    try {
      result = await execute({
        command: input.gh ?? 'gh',
        args: [
          'run',
          'watch',
          String(input.runId),
          ...(input.repository === undefined ? [] : ['--repo', input.repository]),
          '--exit-status',
        ],
        cwd: input.cwd,
        descendants: 'terminate-after-leader',
        timeoutMs: input.timeoutMs ?? WORKFLOW_WATCH_TIMEOUT_MS,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
    } catch (cause) {
      throw new WorkflowWatchError(
        input.runId,
        `GitHub Actions watch failed for run ${input.runId}${input.repository === undefined ? '' : ` in ${input.repository}`}: ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
    if (result.stdout) console.log(result.stdout);
    if (result.exitCode === 0) return;
    const status = parseGhHttpStatus(`${result.stdout}\n${result.stderr}`);
    if (status === null || !TRANSIENT_GH_STATUSES.has(status)) {
      throw new WorkflowWatchError(
        input.runId,
        `GitHub Actions run ${input.runId} failed: ${result.stderr || result.stdout}`,
      );
    }
    if (attempt === attempts) {
      throw new WorkflowWatchError(
        input.runId,
        `GitHub Actions watch exhausted for existing run ${input.runId}`,
      );
    }
    await (input.sleep ?? Bun.sleep)(backoffMs * attempt);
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
  status: z.string(),
  conclusion: z.string().nullable(),
});

const WorkflowRunsPageSchema = z.looseObject({
  total_count: z.number().int().nonnegative(),
  workflow_runs: z.array(
    z.looseObject({
      id: z.number().int().positive(),
      head_sha: z.string(),
      head_branch: z.string().nullable().optional(),
      status: z.string(),
      conclusion: z.string().nullable(),
    }),
  ),
});

/** A workflow run as GitHub lists it: `status` is `completed` once it has a `conclusion`. */
export type WorkflowRun = { id: number; status: string; conclusion: string | null };

const WORKFLOW_RUNS_PER_PAGE = 100;
const WORKFLOW_RUNS_MAX_PAGES = 100;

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
  let raw: unknown;
  try {
    raw = JSON.parse(response.stdout);
  } catch (cause) {
    throw new Error(
      `GitHub Actions run ${input.runId} in ${input.repository} returned invalid JSON`,
      { cause },
    );
  }
  const parsed = WorkflowRunRecordSchema.safeParse(raw);
  if (!parsed.success)
    throw new Error(
      `GitHub Actions run ${input.runId} in ${input.repository} returned an invalid run record: ${parsed.error.message}`,
    );
  if (parsed.data.id !== input.runId)
    throw new Error(
      `GitHub Actions run lookup for ${input.runId} in ${input.repository} returned mismatched run ${parsed.data.id}`,
    );
  return {
    id: parsed.data.id,
    status: parsed.data.status,
    conclusion: parsed.data.conclusion,
  };
}

/**
 * The latest run of `workflow` for exactly the commit `sha`, or `null` when it has none.
 *
 * The workflow's runs are paginated through the REST API (`per_page=100`) and matched client-side
 * by `head_sha` (and `head_branch` when named): GitHub's commit filter leaves out a run that is
 * still going, and a fixed single-page listing misses runs beyond its first page. Returns `null`
 * only after a complete scan reaches `total_count`; a truncated, non-advancing or malformed page
 * throws instead of reporting absence.
 */
export async function findWorkflowRun(input: {
  repository: string;
  workflow: string;
  sha: string;
  cwd: string;
  event?: string;
  branch?: string;
  gh?: string;
  execute?: StageCapture;
}): Promise<WorkflowRun | null> {
  const seenIds = new Set<number>();
  for (let page = 1; page <= WORKFLOW_RUNS_MAX_PAGES; page += 1) {
    const params = new URLSearchParams({
      per_page: String(WORKFLOW_RUNS_PER_PAGE),
      page: String(page),
    });
    if (input.event !== undefined) params.set('event', input.event);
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
        `GitHub Actions workflow runs for ${input.workflow} in ${input.repository} (page ${page}) returned invalid JSON`,
        { cause },
      );
    }
    const parsed = WorkflowRunsPageSchema.safeParse(raw);
    if (!parsed.success)
      throw new Error(
        `GitHub Actions workflow runs for ${input.workflow} in ${input.repository} (page ${page}) returned an invalid payload: ${parsed.error.message}`,
      );
    const { total_count: totalCount, workflow_runs: runs } = parsed.data;
    if (totalCount === 0 && runs.length === 0) return null;
    let added = 0;
    for (const candidate of runs) {
      if (!seenIds.has(candidate.id)) {
        seenIds.add(candidate.id);
        added += 1;
      }
      if (
        candidate.head_sha === input.sha &&
        (input.branch === undefined || candidate.head_branch === input.branch)
      ) {
        return {
          id: candidate.id,
          status: candidate.status,
          conclusion: candidate.conclusion,
        };
      }
    }
    if (runs.length === 0) {
      if (seenIds.size >= totalCount) return null;
      throw new Error(
        `GitHub Actions workflow runs for ${input.workflow} in ${input.repository} returned an empty page ${page} after ${seenIds.size} of ${totalCount} run(s)`,
      );
    }
    if (added === 0)
      throw new Error(
        `GitHub Actions workflow runs for ${input.workflow} in ${input.repository} did not advance on page ${page} (${seenIds.size} seen, total_count ${totalCount})`,
      );
    if (runs.length < WORKFLOW_RUNS_PER_PAGE) {
      if (seenIds.size >= totalCount) return null;
      throw new Error(
        `GitHub Actions workflow runs for ${input.workflow} in ${input.repository} truncated on page ${page}: saw ${seenIds.size} of ${totalCount} run(s)`,
      );
    }
  }
  throw new Error(
    `GitHub Actions workflow runs for ${input.workflow} in ${input.repository} exceeded ${WORKFLOW_RUNS_MAX_PAGES} pages without completing`,
  );
}
