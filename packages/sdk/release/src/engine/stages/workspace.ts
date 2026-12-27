import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from '../command.ts';
import { operatorLine } from '../command-output.ts';
import { pathExists, type ReleaseLayout } from '../layout.ts';
import type { ReleaseOptions } from '../options-schema.ts';
import type { WorkspaceSyncOutcome } from '../schema-core.ts';

const STATUS_LINE_LIMIT = 20;
const STDERR_LIMIT = 4_096;
const WorkspaceSyncStatusSchema = z.enum([
  'synced',
  'skipped-dirty',
  'skipped-missing',
  'skipped-branch',
  'skipped-snapshot',
  'failed',
]);
const LastWorkspaceOutcomeSchema = z.object({
  status: WorkspaceSyncStatusSchema,
  reason: z.string().min(1),
  observedAt: UtcInstantSchema,
});
const WorkspaceSyncStateSchema = z.object({
  schemaVersion: z.literal(2),
  lastSuccessfulSync: z
    .object({ sha: GitShaSchema, syncedAt: UtcInstantSchema })
    .nullable(),
  lastOutcome: LastWorkspaceOutcomeSchema.nullable(),
});

type SyncState = z.infer<typeof WorkspaceSyncStateSchema>;

function statePath(layout: ReleaseLayout): string {
  return path.join(layout.stateRoot, 'runtime', 'workspace-sync.json');
}

async function readSyncState(layout: ReleaseLayout): Promise<SyncState | null> {
  try {
    return WorkspaceSyncStateSchema.parse(
      JSON.parse(await readFile(statePath(layout), 'utf8')),
    );
  } catch (error) {
    // tolerates: the last sync is advisory; a record that is absent or not this schema is a first sync.
    if (isMissing(error) || error instanceof z.ZodError || error instanceof SyntaxError)
      return null;
    throw error;
  }
}

async function writeSyncState(layout: ReleaseLayout, state: SyncState): Promise<void> {
  const target = statePath(layout);
  await mkdirExactMode(path.dirname(target), { mode: 0o750, recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o644 });
}

async function recordOutcome(
  layout: ReleaseLayout,
  previous: SyncState | null,
  result: WorkspaceSyncOutcome,
): Promise<WorkspaceSyncOutcome> {
  const successful =
    result.status === 'synced' && result.detail.requestedSha
      ? {
          sha: result.detail.requestedSha,
          syncedAt: result.detail.observedAt,
        }
      : (previous?.lastSuccessfulSync ?? null);
  await writeSyncState(layout, {
    schemaVersion: 2,
    lastSuccessfulSync: successful,
    lastOutcome: {
      status: result.status,
      reason: result.detail.reason,
      observedAt: result.detail.observedAt,
    },
  });
  return result;
}

function boundedLines(value: string): { lines: string[]; count: number } {
  const lines = value ? value.split('\n') : [];
  return { lines: lines.slice(0, STATUS_LINE_LIMIT), count: lines.length };
}

function outcome(input: {
  status: WorkspaceSyncOutcome['status'];
  reason: WorkspaceSyncOutcome['detail']['reason'];
  requestedSha: string;
  prior: SyncState | null;
  statusText?: string;
  exitCode?: number | null;
  stderr?: string | null;
  workspaceHead?: string | null;
}): WorkspaceSyncOutcome {
  const status = boundedLines(input.statusText ?? '');
  return {
    schemaVersion: 2,
    status: input.status,
    detail: {
      reason: input.reason,
      observedAt: new Date().toISOString(),
      statusLines: status.lines,
      statusLineCount: status.count,
      exitCode: input.exitCode ?? null,
      stderr: input.stderr?.slice(0, STDERR_LIMIT) || null,
      workspaceHead: input.workspaceHead ?? null,
      requestedSha: input.requestedSha,
      previousSuccessfulSync: input.prior?.lastSuccessfulSync ?? null,
      previousOutcome: input.prior?.lastOutcome ?? null,
    },
  };
}

/*
 * Mirror the activated release into the owner's declared working clone.
 *
 * The truth of "what runs" lives in the current symlink and the receipt; this
 * step keeps the human-facing folder equal to it after every committed
 * activation. Every skip is recorded, never invented: a dirty clone is a
 * workspace revision in progress and is not touched, a snapshot is not on the
 * branch and cannot fast-forward a clone that is. Fail-open by contract — a
 * workspace problem is data in the attempt, not a failed release.
 */
export async function syncDeclaredWorkspace(
  options: ReleaseOptions,
  layout: ReleaseLayout,
): Promise<WorkspaceSyncOutcome | null> {
  const declared = options.project.workspace;
  if (!declared) return null;
  const prior = await readSyncState(layout);
  const git = (...args: string[]) =>
    runStageCommand({
      command: 'git',
      args,
      cwd: declared.path,
      pathPolicy: 'bounded-system',
      descendants: 'terminate-after-leader',
      timeoutMs: STAGE_QUERY_TIMEOUT_MS,
      output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'judge' },
    });
  if (options.snapshotBase) {
    return recordOutcome(
      layout,
      prior,
      outcome({
        status: 'skipped-snapshot',
        reason: 'snapshot',
        requestedSha: options.sha,
        prior,
        statusText: `snapshot of ${options.snapshotBase.slice(0, 7)} is not on ${options.project.branch}`,
      }),
    );
  }
  if (!(await pathExists(path.join(declared.path, '.git')))) {
    return recordOutcome(
      layout,
      prior,
      outcome({
        status: 'skipped-missing',
        reason: 'missing',
        requestedSha: options.sha,
        prior,
        statusText: declared.path,
      }),
    );
  }
  const branch = await git('branch', '--show-current');
  if (branch.exitCode !== 0 || branch.stdout !== options.project.branch) {
    return recordOutcome(
      layout,
      prior,
      outcome({
        status: 'skipped-branch',
        reason: branch.exitCode === 0 ? 'branch-mismatch' : 'command-failed',
        requestedSha: options.sha,
        prior,
        statusText: branch.stdout || 'no current branch',
        exitCode: branch.exitCode,
        stderr: branch.stderr,
      }),
    );
  }
  const head = await git('rev-parse', 'HEAD');
  const workspaceHead = head.exitCode === 0 ? head.stdout : null;
  const status = await git('status', '--porcelain=v1', '--untracked-files=all');
  if (status.exitCode !== 0) {
    return recordOutcome(
      layout,
      prior,
      outcome({
        status: 'failed',
        reason: 'command-failed',
        requestedSha: options.sha,
        prior,
        exitCode: status.exitCode,
        stderr: status.stderr || 'git status failed',
        workspaceHead,
      }),
    );
  }
  if (status.stdout) {
    return recordOutcome(
      layout,
      prior,
      outcome({
        status: 'skipped-dirty',
        reason: 'dirty',
        requestedSha: options.sha,
        prior,
        statusText: status.stdout,
        exitCode: 0,
        workspaceHead,
      }),
    );
  }
  const fetch = await git(
    'fetch',
    layout.repositoryRoot,
    `refs/heads/${options.project.branch}`,
  );
  if (fetch.exitCode !== 0) {
    return recordOutcome(
      layout,
      prior,
      outcome({
        status: 'failed',
        reason: 'command-failed',
        requestedSha: options.sha,
        prior,
        exitCode: fetch.exitCode,
        stderr: fetch.stderr || 'git fetch failed',
        workspaceHead,
      }),
    );
  }
  const merge = await git('merge', '--ff-only', options.sha);
  if (merge.exitCode !== 0) {
    return recordOutcome(
      layout,
      prior,
      outcome({
        status: 'failed',
        reason: 'command-failed',
        requestedSha: options.sha,
        prior,
        exitCode: merge.exitCode,
        stderr: merge.stderr || 'fast-forward failed',
        workspaceHead,
      }),
    );
  }
  operatorLine(`✓ workspace synced to ${options.sha.slice(0, 7)}: ${declared.path}`);
  return recordOutcome(
    layout,
    prior,
    outcome({
      status: 'synced',
      reason: 'synced',
      requestedSha: options.sha,
      prior,
      workspaceHead: options.sha,
    }),
  );
}
