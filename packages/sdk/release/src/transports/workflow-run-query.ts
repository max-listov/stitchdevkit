import { z } from 'zod';
import {
  type CapturedCommand,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../engine/command.ts';
import { askIdempotentGh } from './gh-idempotent.ts';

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
 * Execute one read-only `gh api` GET query through the one retry loop of an idempotent `gh` call
 * (`askIdempotentGh`): transient HTTP statuses (429, 5xx), transient transport errors and
 * single-call command timeouts are asked again with a linear backoff. Non-transient failures
 * return or throw fail-closed on the first attempt.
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
  const execute = input.execute ?? runStageCommand;
  const command = input.command ?? 'gh';
  const timeoutMs = input.timeoutMs ?? STAGE_QUERY_TIMEOUT_MS;
  return await askIdempotentGh<CapturedCommand>({
    ask: async () =>
      await execute({
        command,
        args: input.args,
        cwd: input.cwd,
        descendants: 'terminate-after-leader',
        timeoutMs,
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      }),
    ...(input.attempts === undefined ? {} : { attempts: input.attempts }),
    ...(input.backoffMs === undefined ? {} : { backoffMs: input.backoffMs }),
    ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
  });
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
