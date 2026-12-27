import path from 'node:path';
import { z } from 'zod';
import type { NodeRunProgress } from '../../../src/run-progress-contract.ts';
import { readRunProgressFiles } from '../../../src/run-progress-files.ts';
import { refusesRealNodeRoot } from '../../../src/run-progress-store.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import {
  type CapturedCommand,
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  type StageCapture,
} from '../engine/command.ts';
import { parseGhHttpStatus } from '../foreign-text/gh.ts';
import { parseGithubRemoteRepository } from '../library/origin.ts';
import { isValidGithubRepositorySlug } from '../npm/contracts.ts';
import { readNodePublications } from '../publication/node-publications.ts';
import { readNodeReleases } from '../release-history/read.ts';
import { GH_TIMEOUT_MS, githubCommandEnvironment } from '../transports/github-client.ts';
import {
  readWorkflowRunJobs,
  type WorkflowRunJob,
} from '../transports/workflow-run-progress.ts';
import { runReadOnlyGhApi } from '../transports/workflow-run-query.ts';
import {
  readCachedCiRun,
  resolveCiRunCacheRoot,
  writeCachedCiRun,
} from './ci-run-cache.ts';
import {
  CI_RUN_ACTIVE_CACHE_TTL_MS,
  CI_RUN_COMPLETED_CACHE_TTL_MS,
  type CiRunConclusion,
  type CiRunStatus,
  type CiRunSummary,
  type CiRunUnavailableReason,
  type NodeCiRunSnapshot,
  NodeCiRunSnapshotSchema,
} from './ci-run-contract.ts';
import { nodeRunProgressRoot } from './run-history.ts';

const POSITIVE_DIGITS = /^[1-9]\d{0,15}$/;
const GIT_REMOTE_TIMEOUT_MS = 5_000;
const RELEASE_CORRELATION_LIMIT = 50;

const GithubActionsRunPayloadSchema = z.looseObject({
  id: z.number().int().positive(),
  name: z.string().min(1).nullable().optional(),
  path: z.string().min(1).nullable().optional(),
  head_branch: z.string().min(1).nullable().optional(),
  head_sha: z.string().min(1).nullable().optional(),
  status: z.string().min(1),
  conclusion: z.string().nullable().optional(),
  run_started_at: UtcInstantSchema.nullable().optional(),
  created_at: UtcInstantSchema.nullable().optional(),
  updated_at: UtcInstantSchema.nullable().optional(),
  html_url: z.url().nullable().optional(),
});

/** Input to `readCiRun`, reading one live or historical GitHub Actions workflow run by id. */
export interface ReadCiRunInput {
  /** Positive integer GitHub Actions run id (or decimal string). */
  runId: number | string;
  /** GitHub `owner/repo` slug; resolved from cache, live wait, or `cwd` origin when omitted. */
  repository?: string;
  /** Optional project id hint used to narrow local DevKit release/publication correlation. */
  project?: string;
  /** Working directory used to resolve git `origin` or spawn `gh` (defaults to `process.cwd()`). */
  cwd?: string;
  /** Explicit cache directory override; defaults to `<devkit state>/ci-runs`. */
  cacheRoot?: string;
  /** Explicit `run-progress` directory override for live `kind: 'wait'` correlation. */
  progressRoot?: string;
  /** Explicit release-history directory override for `releaseId` correlation in isolated tests. */
  releaseHistoryRoot?: string;
  /** Explicit `gh` executable name or absolute path (defaults to `'gh'`). */
  gh?: string;
  /** Cache TTL in milliseconds for active (`queued`/`in_progress`) runs (default 15 s). */
  activeTtlMs?: number;
  /** Cache TTL in milliseconds for completed runs (default 24 h). */
  completedTtlMs?: number;
  /** Per-request timeout for GitHub queries in milliseconds (default `GH_TIMEOUT_MS`). */
  timeoutMs?: number;
  /** Bypass a fresh cached snapshot and re-query GitHub (updating cache on success). */
  refresh?: boolean;
  /** Clock override for deterministic tests. */
  now?: () => Date;
  /** Environment override used for DevKit state paths and `gh` credentials. */
  environment?: Readonly<Record<string, string | undefined>>;
  /** Command capture seam for unit tests without spawning real `gh` or `git`. */
  execute?: StageCapture;
  /** Retry sleep seam for deterministic unit tests. */
  sleep?: (milliseconds: number) => Promise<void>;
}

function parseRunId(value: number | string): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  const trimmed = value.trim();
  if (!POSITIVE_DIGITS.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

function normalizeRunStatus(raw: string): CiRunStatus | null {
  if (raw === 'completed') return 'completed';
  if (raw === 'in_progress') return 'in_progress';
  if (raw === 'queued' || raw === 'requested' || raw === 'waiting' || raw === 'pending') {
    return 'queued';
  }
  return null;
}

function normalizeRunConclusion(raw: string | null | undefined): CiRunConclusion | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (
    raw === 'success' ||
    raw === 'failure' ||
    raw === 'cancelled' ||
    raw === 'skipped' ||
    raw === 'neutral' ||
    raw === 'timed_out'
  ) {
    return raw;
  }
  return 'failure';
}

function workflowDisplayName(
  payload: z.infer<typeof GithubActionsRunPayloadSchema>,
): string {
  if (payload.name && payload.name.trim().length > 0) return payload.name.trim();
  if (payload.path && payload.path.trim().length > 0) {
    return path.basename(payload.path.trim());
  }
  return `run #${payload.id}`;
}

function summarizeJobs(jobs: readonly WorkflowRunJob[] | null): {
  readonly doneJobs: number | null;
  readonly totalJobs: number | null;
  readonly currentOrFailedJob: string | null;
} {
  if (jobs === null) {
    return { doneJobs: null, totalJobs: null, currentOrFailedJob: null };
  }
  let doneJobs = 0;
  let failedJob: string | null = null;
  let runningJob: string | null = null;
  for (const job of jobs) {
    if (job.status === 'completed') {
      doneJobs += 1;
      if (
        failedJob === null &&
        job.conclusion !== 'success' &&
        job.conclusion !== 'neutral' &&
        job.conclusion !== 'skipped'
      ) {
        failedJob = job.name;
      }
    } else if (runningJob === null && job.status === 'in_progress') {
      runningJob = job.name;
    }
  }
  return {
    doneJobs,
    totalJobs: jobs.length,
    currentOrFailedJob: failedJob ?? runningJob ?? null,
  };
}

function computeDurationMs(input: {
  readonly status: CiRunStatus;
  readonly startedAt: string | null;
  readonly updatedAt: string | null;
  readonly nowMs: number;
}): number | null {
  if (input.startedAt === null || input.status === 'queued') return null;
  const startMs = Date.parse(input.startedAt);
  if (!Number.isFinite(startMs)) return null;
  if (input.status === 'completed') {
    if (input.updatedAt === null) return null;
    const endMs = Date.parse(input.updatedAt);
    return Number.isFinite(endMs) && endMs >= startMs
      ? Math.round(endMs - startMs)
      : null;
  }
  return Math.max(0, Math.round(input.nowMs - startMs));
}

function createGhExecutor(
  execute: StageCapture | undefined,
  environment: Readonly<Record<string, string | undefined>> | undefined,
): StageCapture {
  if (execute !== undefined) return execute;
  const ghEnv = githubCommandEnvironment(environment);
  return async (command) => {
    const env = command.env ? { ...ghEnv, ...command.env } : ghEnv;
    if (command.timeoutMs !== undefined) {
      return await runStageCommand({
        ...command,
        descendants: 'terminate-after-leader',
        timeoutMs: command.timeoutMs,
        output: command.output,
        env,
      });
    }
    if (command.signal !== undefined) {
      return await runStageCommand({
        ...command,
        descendants: 'terminate-after-leader',
        signal: command.signal,
        output: command.output,
        env,
      });
    }
    throw new Error('ci-run: command requires timeoutMs or signal');
  };
}

async function resolveRepositoryFromGitOrigin(
  cwd: string,
  execute: StageCapture,
): Promise<string | null> {
  let result: CapturedCommand;
  try {
    result = await execute({
      command: 'git',
      args: ['remote', 'get-url', 'origin'],
      cwd,
      descendants: 'terminate-after-leader',
      timeoutMs: GIT_REMOTE_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
  } catch {
    // tolerates: missing git or non-repository cwd simply leaves repository unresolved.
    return null;
  }
  if (result.exitCode !== 0) return null;
  const firstLine = result.stdout.split(/\r?\n/)[0]?.trim() ?? '';
  return parseGithubRemoteRepository(firstLine);
}

async function findLiveWaitForRun(input: {
  readonly runId: number;
  readonly progressRoot?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly now: () => Date;
}): Promise<NodeRunProgress | null> {
  let root = input.progressRoot;
  if (root === undefined) {
    if (refusesRealNodeRoot(input.environment)) return null;
    // tolerates: missing or unreadable node run-progress root skips live wait correlation.
    root = await nodeRunProgressRoot().catch(() => undefined);
  }
  if (root === undefined) return null;
  // tolerates: unreadable run-progress store never blocks GitHub observation.
  const runs = await readRunProgressFiles(root, { now: input.now }).catch(() => []);
  const marker = new RegExp(`#${input.runId}(?:\\b|$)`);
  const matched = runs.find((entry) => entry.kind === 'wait' && marker.test(entry.label));
  return matched ?? null;
}

function liveWaitToCiRunSummary(
  wait: NodeRunProgress,
  runId: number,
  repository: string,
  nowMs: number,
): CiRunSummary {
  const workflowLabel = wait.label.replace(new RegExp(`\\s*#${runId}\\b.*$`), '').trim();
  const totalJobs = wait.steps.length > 0 ? wait.steps.length : null;
  const doneJobs =
    totalJobs === null
      ? null
      : wait.steps.filter(
          (step) =>
            step.status === 'passed' ||
            step.status === 'skipped' ||
            step.status === 'failed',
        ).length;
  const failedStep = wait.steps.find((step) => step.status === 'failed')?.name ?? null;
  const runningStep = wait.steps.find((step) => step.status === 'running')?.name ?? null;
  const status: CiRunStatus = wait.status === 'running' ? 'in_progress' : 'completed';
  const conclusion: CiRunConclusion | null =
    status === 'in_progress'
      ? null
      : wait.status === 'passed'
        ? 'success'
        : wait.status === 'aborted'
          ? 'cancelled'
          : wait.status === 'expired'
            ? 'timed_out'
            : 'failure';
  const updatedAt = wait.finishedAt ?? wait.updatedAt;
  return {
    runId,
    repository,
    workflow: workflowLabel.length > 0 ? workflowLabel : `run #${runId}`,
    branch: null,
    sha: null,
    status,
    conclusion,
    doneJobs,
    totalJobs,
    currentOrFailedJob: failedStep ?? runningStep ?? wait.failedStep ?? null,
    startedAt: wait.startedAt,
    updatedAt,
    durationMs: computeDurationMs({
      status,
      startedAt: wait.startedAt,
      updatedAt,
      nowMs,
    }),
    url: `https://github.com/${repository}/actions/runs/${runId}`,
  };
}

async function correlateReleaseId(input: {
  readonly sha: string | null;
  readonly project?: string;
  readonly releaseHistoryRoot?: string;
  readonly environment?: Readonly<Record<string, string | undefined>>;
}): Promise<string | undefined> {
  if (input.sha === null) return undefined;
  const allowHostState =
    input.releaseHistoryRoot !== undefined || !refusesRealNodeRoot(input.environment);
  if (!allowHostState) return undefined;

  if (input.releaseHistoryRoot === undefined) {
    // tolerates: optional active-publication correlation never breaks CI run reading.
    const pubSnap = await readNodePublications().catch(() => null);
    if (pubSnap?.status === 'ok') {
      const matchedPub = pubSnap.publications.find(
        (pub) =>
          pub.sha === input.sha &&
          (input.project === undefined || pub.projectId === input.project),
      );
      if (matchedPub !== undefined) return matchedPub.invocationId;
    }
  }

  // tolerates: optional release-history correlation never breaks CI run reading.
  const page = await readNodeReleases(
    {
      ...(input.project === undefined ? {} : { project: input.project }),
      limit: RELEASE_CORRELATION_LIMIT,
    },
    input.releaseHistoryRoot,
  ).catch(() => null);
  const matchedRelease = page?.releases.find((entry) => entry.sha === input.sha);
  return matchedRelease?.id;
}

/**
 * Read one live or historical GitHub Actions workflow run by `runId` through DevKit's shared
 * GitHub API transport and state cache.
 *
 * Returns `{ status: 'ok', source, run }` from fresh cache (`15 s` active / `24 h` completed),
 * live GitHub REST API (run metadata + paginated latest-attempt jobs + optional `releaseId`
 * correlation), or a matching active `kind: 'wait'` record when `gh` is unreachable. Never
 * collapses missing access, network errors or `404` into empty zeroes: returns
 * `{ status: 'unavailable', reason, detail }` instead.
 */
export async function readCiRun(input: ReadCiRunInput): Promise<NodeCiRunSnapshot> {
  const now = input.now ?? (() => new Date());
  const nowDate = now();
  const nowMs = nowDate.getTime();
  const observedAt = nowDate.toISOString();

  const unavailable = (
    reason: CiRunUnavailableReason,
    detail: string,
  ): NodeCiRunSnapshot =>
    NodeCiRunSnapshotSchema.parse({
      status: 'unavailable',
      observedAt,
      reason,
      detail,
    });

  const runId = parseRunId(input.runId);
  if (runId === null) {
    return unavailable(
      'invalid-input',
      `invalid GitHub Actions runId: ${String(input.runId)}`,
    );
  }
  if (input.repository !== undefined && !isValidGithubRepositorySlug(input.repository)) {
    return unavailable(
      'invalid-input',
      `invalid GitHub repository slug: ${input.repository}`,
    );
  }

  const activeTtlMs = input.activeTtlMs ?? CI_RUN_ACTIVE_CACHE_TTL_MS;
  const completedTtlMs = input.completedTtlMs ?? CI_RUN_COMPLETED_CACHE_TTL_MS;
  const cacheRoot = resolveCiRunCacheRoot({
    ...(input.cacheRoot === undefined ? {} : { cacheRoot: input.cacheRoot }),
    ...(input.environment === undefined ? {} : { environment: input.environment }),
  });

  const cached = await readCachedCiRun({
    cacheRoot,
    runId,
    ...(input.repository === undefined ? {} : { repository: input.repository }),
    nowMs,
    activeTtlMs,
    completedTtlMs,
    ...(input.refresh ? { bypassFresh: true } : {}),
  });
  if (cached.fresh !== null) {
    return NodeCiRunSnapshotSchema.parse({
      status: 'ok',
      observedAt,
      source: 'cache',
      run: cached.fresh,
    });
  }

  const execute = createGhExecutor(input.execute, input.environment);
  const cwd = input.cwd ?? process.cwd();
  const liveWait = await findLiveWaitForRun({
    runId,
    ...(input.progressRoot === undefined ? {} : { progressRoot: input.progressRoot }),
    ...(input.environment === undefined ? {} : { environment: input.environment }),
    now,
  });

  let repository = input.repository ?? cached.staleRepository ?? null;
  if (repository === null && input.cwd !== undefined) {
    repository = await resolveRepositoryFromGitOrigin(input.cwd, execute);
  }
  if (repository === null && liveWait?.cwd) {
    repository = await resolveRepositoryFromGitOrigin(liveWait.cwd, execute);
  }
  if (repository === null) {
    return unavailable(
      'repository-unresolved',
      `could not resolve GitHub repository for CI run ${runId}; supply repository (owner/repo) or a git checkout cwd`,
    );
  }

  const timeoutMs = input.timeoutMs ?? GH_TIMEOUT_MS;
  let response: CapturedCommand;
  try {
    response = await runReadOnlyGhApi({
      ...(input.gh === undefined ? {} : { command: input.gh }),
      args: ['api', '--method', 'GET', `repos/${repository}/actions/runs/${runId}`],
      cwd,
      execute,
      timeoutMs,
      ...(input.sleep === undefined ? {} : { sleep: input.sleep }),
    });
  } catch (error) {
    if (liveWait !== null && liveWait.status === 'running') {
      return NodeCiRunSnapshotSchema.parse({
        status: 'ok',
        observedAt,
        source: 'live-wait',
        run: liveWaitToCiRunSummary(liveWait, runId, repository, nowMs),
      });
    }
    return unavailable(
      'gh-unavailable',
      error instanceof Error ? error.message : String(error),
    );
  }

  if (response.exitCode !== 0) {
    const diagnostic = `${response.stdout}\n${response.stderr}`.trim();
    if (parseGhHttpStatus(diagnostic) === 404) {
      return unavailable(
        'not-found',
        `GitHub Actions run ${runId} was not found in ${repository}`,
      );
    }
    if (liveWait !== null && liveWait.status === 'running') {
      return NodeCiRunSnapshotSchema.parse({
        status: 'ok',
        observedAt,
        source: 'live-wait',
        run: liveWaitToCiRunSummary(liveWait, runId, repository, nowMs),
      });
    }
    return unavailable(
      'gh-unavailable',
      response.stderr || response.stdout || `gh api exited ${response.exitCode}`,
    );
  }

  let raw: unknown;
  try {
    raw = JSON.parse(response.stdout);
  } catch (error) {
    return unavailable(
      'payload-invalid',
      `GitHub Actions run ${runId} in ${repository} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = GithubActionsRunPayloadSchema.safeParse(raw);
  if (!parsed.success || parsed.data.id !== runId) {
    return unavailable(
      'payload-invalid',
      parsed.success
        ? `GitHub Actions run lookup for ${runId} in ${repository} returned mismatched run ${parsed.data.id}`
        : `GitHub Actions run ${runId} in ${repository} returned an invalid payload: ${parsed.error.message}`,
    );
  }

  const status = normalizeRunStatus(parsed.data.status);
  if (status === null) {
    return unavailable(
      'payload-invalid',
      `GitHub Actions run ${runId} in ${repository} returned unsupported status "${parsed.data.status}"`,
    );
  }

  const jobs = await readWorkflowRunJobs({
    runId,
    cwd,
    repository,
    ...(input.gh === undefined ? {} : { gh: input.gh }),
    execute,
    remainingMs: () => timeoutMs,
  });
  const { doneJobs, totalJobs, currentOrFailedJob } = summarizeJobs(jobs);
  const startedAt = parsed.data.run_started_at ?? parsed.data.created_at ?? null;
  const updatedAt = parsed.data.updated_at ?? null;
  const sha = parsed.data.head_sha ?? null;
  const releaseId = await correlateReleaseId({
    sha,
    ...(input.project === undefined ? {} : { project: input.project }),
    ...(input.releaseHistoryRoot === undefined
      ? {}
      : { releaseHistoryRoot: input.releaseHistoryRoot }),
    ...(input.environment === undefined ? {} : { environment: input.environment }),
  });

  const run: CiRunSummary = {
    runId,
    repository,
    workflow: workflowDisplayName(parsed.data),
    branch: parsed.data.head_branch ?? null,
    sha,
    status,
    conclusion:
      status === 'completed' ? normalizeRunConclusion(parsed.data.conclusion) : null,
    doneJobs,
    totalJobs,
    currentOrFailedJob,
    startedAt,
    updatedAt,
    durationMs: computeDurationMs({ status, startedAt, updatedAt, nowMs }),
    url: parsed.data.html_url ?? `https://github.com/${repository}/actions/runs/${runId}`,
    ...(releaseId === undefined ? {} : { releaseId }),
  };

  await writeCachedCiRun({ cacheRoot, run, cachedAt: observedAt });

  return NodeCiRunSnapshotSchema.parse({
    status: 'ok',
    observedAt,
    source: 'github',
    run,
  });
}
