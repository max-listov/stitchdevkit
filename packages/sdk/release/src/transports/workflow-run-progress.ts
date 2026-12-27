import { z } from 'zod';
import {
  openRunProgress,
  type RunProgressSession,
  type RunProgressStepUpdate,
} from '../../../src/run-progress.ts';
import type { RunProgressStepStatus } from '../../../src/run-progress-contract.ts';
import {
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
  type StageCapture,
} from '../engine/command.ts';
import { passportProjectOf } from '../product/passport-project.ts';

/**
 * Live `kind: 'wait'` progress reporting for GitHub Actions workflow runs and external release
 * waits. Publishes into the shared `run-progress/.waits/` store read by `devkit queue`,
 * monitoring observers and session strips without occupying a node run place.
 */

const WORKFLOW_JOBS_PER_PAGE = 100;
const WORKFLOW_JOBS_MAX_PAGES = 10;

const WorkflowRunJobSchema = z.looseObject({
  id: z.number().int().positive(),
  name: z.string().min(1),
  status: z.string().min(1),
  conclusion: z.string().nullable().optional(),
  started_at: z.string().nullable().optional(),
  completed_at: z.string().nullable().optional(),
});

const WorkflowRunJobsPageSchema = z.looseObject({
  total_count: z.number().int().nonnegative(),
  jobs: z.array(WorkflowRunJobSchema),
});

export type WorkflowRunJob = z.infer<typeof WorkflowRunJobSchema>;

/** Live progress snapshot observed while watching one GitHub Actions workflow run. */
export interface WorkflowRunProgress {
  readonly runId: number;
  readonly workflow: string | null;
  readonly workflowName: string | null;
  readonly stage: string | null;
  readonly status: string;
  readonly conclusion: string | null;
  readonly completedJobs: number;
  readonly totalJobs: number;
  readonly activeJobs: readonly string[];
  readonly failedJobs: readonly string[];
  readonly runAttempt: number | null;
}

export function buildWorkflowWaitLabel(input: {
  readonly label?: string;
  readonly stage?: string;
  readonly workflow?: string;
  readonly workflowName?: string;
  readonly runId?: number;
}): string {
  if (input.label !== undefined && input.label.trim().length > 0) {
    return input.label.trim().slice(0, 200);
  }
  const parts: string[] = [];
  if (input.stage !== undefined && input.stage.trim().length > 0) {
    parts.push(input.stage.trim());
  }
  const workflowPart =
    input.workflow !== undefined && input.workflow.trim().length > 0
      ? input.workflow.trim()
      : input.workflowName !== undefined && input.workflowName.trim().length > 0
        ? input.workflowName.trim()
        : null;
  if (workflowPart !== null) parts.push(workflowPart);
  const base = parts.length > 0 ? parts.join(' · ') : 'GitHub Actions';
  const withId = input.runId === undefined ? base : `${base} #${input.runId}`;
  return withId.slice(0, 200);
}

export async function resolveWorkflowWaitProject(input: {
  readonly project?: string;
  readonly cwd: string;
  readonly repository?: string;
}): Promise<string | null> {
  if (input.project !== undefined && input.project.trim().length > 0) {
    return input.project.trim();
  }
  // tolerates: missing or unreadable passport in cwd falls back to repository slug or null.
  const fromPassport = await passportProjectOf(input.cwd).catch(() => null);
  if (fromPassport !== null) return fromPassport;
  if (input.repository !== undefined) {
    const repoName = input.repository.split('/')[1]?.trim();
    if (repoName && repoName.length > 0) return repoName;
  }
  return null;
}

export async function openWorkflowWaitSession(input: {
  readonly label: string;
  readonly initialStep: string;
  readonly project: string | null;
  readonly cwd: string;
  readonly deadlineAt: Date;
  readonly progressRoot?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
  readonly report?: (line: string) => void;
}): Promise<RunProgressSession> {
  const clock = input.now ?? Date.now;
  const session = await openRunProgress({
    kind: 'wait',
    label: input.label,
    project: input.project,
    cwd: input.cwd,
    deadlineAt: input.deadlineAt,
    steps: [{ name: input.initialStep, wave: 1 }],
    ...(input.progressRoot === undefined ? {} : { progressRoot: input.progressRoot }),
    ...(input.environment === undefined ? {} : { environment: input.environment }),
    now: () => new Date(clock()),
    ...(input.report === undefined ? {} : { report: input.report }),
  });
  await session.startStep(input.initialStep);
  return session;
}

function mapJobStatus(
  job: WorkflowRunJob,
  runCompletedSuccess: boolean,
): RunProgressStepStatus {
  if (job.status === 'completed') {
    if (job.conclusion === 'success' || job.conclusion === 'neutral') return 'passed';
    if (job.conclusion === 'skipped') return 'skipped';
    return 'failed';
  }
  if (runCompletedSuccess) return 'passed';
  if (job.status === 'in_progress') return 'running';
  return 'pending';
}

export function mapWorkflowRunProgress(input: {
  readonly run: {
    readonly id: number;
    readonly status: string;
    readonly conclusion: string | null;
    readonly name?: string;
    readonly runAttempt?: number;
  };
  readonly jobs: readonly WorkflowRunJob[] | null;
  readonly workflow?: string;
  readonly stage?: string;
  readonly nowInstant: string;
}): {
  readonly steps: readonly RunProgressStepUpdate[];
  readonly progress: WorkflowRunProgress;
} {
  const { run, jobs } = input;
  const workflowLabel = input.workflow ?? run.name ?? `run #${run.id}`;
  const runCompletedSuccess = run.status === 'completed' && run.conclusion === 'success';
  if (jobs !== null && jobs.length > 0) {
    const activeJobs: string[] = [];
    const failedJobs: string[] = [];
    let completedJobs = 0;
    const steps: RunProgressStepUpdate[] = jobs.map((job) => {
      const status = mapJobStatus(job, runCompletedSuccess);
      if (status === 'passed' || status === 'skipped' || status === 'failed') {
        completedJobs += 1;
      }
      if (status === 'running') activeJobs.push(job.name);
      if (status === 'failed') failedJobs.push(job.name);
      return {
        name: job.name,
        wave: 1,
        status,
        startedAt: job.started_at ?? null,
        finishedAt:
          status === 'passed' || status === 'skipped' || status === 'failed'
            ? (job.completed_at ?? input.nowInstant)
            : null,
      };
    });
    return {
      steps,
      progress: {
        runId: run.id,
        workflow: input.workflow ?? null,
        workflowName: run.name ?? null,
        stage: input.stage ?? null,
        status: run.status,
        conclusion: run.conclusion,
        completedJobs,
        totalJobs: jobs.length,
        activeJobs,
        failedJobs,
        runAttempt: run.runAttempt ?? null,
      },
    };
  }
  const attemptSuffix =
    run.runAttempt !== undefined && run.runAttempt > 1
      ? ` · attempt ${run.runAttempt}`
      : '';
  const phase = run.status === 'completed' ? (run.conclusion ?? 'completed') : run.status;
  const stepName = `${workflowLabel}${attemptSuffix} (${phase})`;
  const stepStatus: RunProgressStepStatus =
    run.status === 'completed'
      ? run.conclusion === 'success'
        ? 'passed'
        : 'failed'
      : 'running';
  return {
    steps: [
      {
        name: stepName,
        wave: 1,
        status: stepStatus,
        startedAt: input.nowInstant,
        finishedAt: run.status === 'completed' ? input.nowInstant : null,
      },
    ],
    progress: {
      runId: run.id,
      workflow: input.workflow ?? null,
      workflowName: run.name ?? null,
      stage: input.stage ?? null,
      status: run.status,
      conclusion: run.conclusion,
      completedJobs: run.status === 'completed' ? 1 : 0,
      totalJobs: 1,
      activeJobs: run.status === 'completed' ? [] : [stepName],
      failedJobs:
        run.status === 'completed' && run.conclusion !== 'success' ? [stepName] : [],
      runAttempt: run.runAttempt ?? null,
    },
  };
}

export function formatWorkflowRunProgressLine(
  label: string,
  progress: WorkflowRunProgress,
): string {
  const counts = `${progress.completedJobs}/${progress.totalJobs} job(s)`;
  const [firstActive, ...otherActive] = progress.activeJobs;
  if (firstActive !== undefined) {
    const more = otherActive.length > 0 ? ` +${otherActive.length}` : '';
    return `→ ${label}: ${counts} · ${firstActive}${more}`;
  }
  if (progress.failedJobs.length > 0) {
    return `→ ${label}: ${counts} · failed: ${progress.failedJobs[0]}`;
  }
  return `→ ${label}: ${counts} (${progress.status})`;
}

/**
 * Fetch the latest attempt's jobs for one GitHub Actions workflow run.
 * Observational and fail-open: a transient error or unsupported endpoint returns `null` so
 * watching the run itself never breaks because of job-list pagination.
 */
export async function readWorkflowRunJobs(input: {
  readonly runId: number;
  readonly cwd: string;
  readonly repository?: string;
  readonly gh?: string;
  readonly execute: StageCapture;
  readonly remainingMs: () => number;
}): Promise<WorkflowRunJob[] | null> {
  const repoPath = input.repository ?? '{owner}/{repo}';
  const jobs: WorkflowRunJob[] = [];
  const seenIds = new Set<number>();

  for (let page = 1; page <= WORKFLOW_JOBS_MAX_PAGES; page += 1) {
    const remaining = input.remainingMs();
    if (remaining <= 0) return null;
    let response: Awaited<ReturnType<StageCapture>>;
    try {
      response = await input.execute({
        command: input.gh ?? 'gh',
        args: [
          'api',
          `repos/${repoPath}/actions/runs/${input.runId}/jobs?per_page=${WORKFLOW_JOBS_PER_PAGE}&filter=latest&page=${page}`,
        ],
        cwd: input.cwd,
        descendants: 'terminate-after-leader',
        timeoutMs: Math.min(STAGE_QUERY_TIMEOUT_MS, remaining),
        output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
      });
    } catch {
      // tolerates: observational job lookup failure never breaks workflow run watch.
      return null;
    }
    if (response.exitCode !== 0) return null;
    let raw: unknown;
    try {
      raw = JSON.parse(response.stdout);
    } catch {
      // tolerates: malformed job JSON degrades to run-level status without failing watch.
      return null;
    }
    const parsed = WorkflowRunJobsPageSchema.safeParse(raw);
    if (!parsed.success) return null;
    let added = 0;
    for (const job of parsed.data.jobs) {
      if (seenIds.has(job.id)) continue;
      seenIds.add(job.id);
      jobs.push(job);
      added += 1;
    }
    if (
      parsed.data.jobs.length < WORKFLOW_JOBS_PER_PAGE ||
      jobs.length >= parsed.data.total_count ||
      added === 0
    ) {
      return jobs;
    }
  }
  return jobs;
}
