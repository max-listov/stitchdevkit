import { z } from 'zod';
import { overranCommandBound } from '../../../src/command-error.ts';
import {
  type CapturedCommand,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../engine/command.ts';
import { isRetryableGhFailure } from '../foreign-text/gh.ts';

const DEFAULT_READ_QUERY_ATTEMPTS = 3;
const DEFAULT_READ_QUERY_BACKOFF_MS = 1_000;

export const WORKFLOW_RUNS_PER_PAGE = 100;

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

export type WorkflowRunsPage = z.infer<typeof WorkflowRunsPageSchema>;
export type WorkflowRunCandidate = WorkflowRunsPage['workflow_runs'][number];

export interface FindWorkflowRunInput {
  repository: string;
  workflow: string;
  sha: string;
  cwd: string;
  event?: string;
  branch?: string;
  conclusion?: string;
  gh?: string;
  attempts?: number;
  backoffMs?: number;
  execute?: StageCapture;
  sleep?: (milliseconds: number) => Promise<void>;
}

/**
 * Execute one read-only `gh api` GET query with bounded linear-backoff retries on transient
 * HTTP statuses (429, 5xx), transient network/transport errors (`status === null`), and single-call
 * command timeouts. Non-transient failures return or throw fail-closed on the first attempt.
 */
export async function runReadOnlyGhApi(input: {
  command?: string;
  args: string[];
  cwd: string;
  execute?: StageCapture;
  attempts?: number;
  backoffMs?: number;
  timeoutMs?: number;
  sleep?: (milliseconds: number) => Promise<void>;
}): Promise<CapturedCommand> {
  const attempts = input.attempts ?? DEFAULT_READ_QUERY_ATTEMPTS;
  if (!Number.isSafeInteger(attempts) || attempts < 1) {
    throw new Error('gh query attempts must be a positive integer');
  }
  const backoffMs = input.backoffMs ?? DEFAULT_READ_QUERY_BACKOFF_MS;
  if (!Number.isFinite(backoffMs) || backoffMs < 0) {
    throw new Error('gh query backoffMs must be a non-negative finite number');
  }
  const execute = input.execute ?? runStageCommand;
  const sleep = input.sleep ?? Bun.sleep;
  const command = input.command ?? 'gh';
  const timeoutMs = input.timeoutMs ?? STAGE_QUERY_TIMEOUT_MS;

  for (let attempt = 1; ; attempt += 1) {
    let result: CapturedCommand;
    try {
      result = await execute({
        command,
        args: input.args,
        cwd: input.cwd,
        descendants: 'terminate-after-leader',
        timeoutMs,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
    } catch (cause) {
      if (overranCommandBound(cause, 'timeout') && attempt < attempts) {
        await sleep(Math.floor(backoffMs * attempt));
        continue;
      }
      throw cause;
    }

    if (result.exitCode === 0) return result;
    const diagnostic = `${result.stdout}\n${result.stderr}`;
    if (!isRetryableGhFailure(diagnostic) || attempt >= attempts) return result;
    await sleep(Math.floor(backoffMs * attempt));
  }
}

/** Fetch and validate one page of workflow runs from GitHub Actions REST API. */
export async function queryWorkflowRunsPage(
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
  const listed = await runReadOnlyGhApi({
    ...(input.gh === undefined ? {} : { command: input.gh }),
    args,
    cwd: input.cwd,
    ...(input.execute === undefined ? {} : { execute: input.execute }),
    ...(input.attempts === undefined ? {} : { attempts: input.attempts }),
    ...(input.backoffMs === undefined ? {} : { backoffMs: input.backoffMs }),
    ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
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
