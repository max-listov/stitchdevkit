import { readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import type { Actor } from './actor.ts';
import { readBoundedRegularBytes } from './bounded-file.ts';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { lstatOrNull, orNullWhenAbsent } from './fs-presence.ts';
import { type NodeRunFailure, NodeRunFailureSchema } from './run-failure-contract.ts';
import { RUN_PROGRESS_RETENTION_MS } from './run-progress-contract.ts';
import {
  findRunProgress,
  RunProgressReadError,
  restoreRunProgressActor,
  runProgressModes,
} from './run-progress-files.ts';
import { isHostRunProgressRoot, refusesRealNodeRoot } from './run-progress-store.ts';
import { recordRun, runTimeSteps, type StartedRun } from './run-record.ts';
import { describeFlake } from './run-same-files.ts';
import {
  describeRunTime,
  describeUndeclaredResource,
  type RunTime,
} from './run-times.ts';
import { TerminalCommandSignal } from './terminal-command.ts';

/*
 * A run that declared no plan of steps leaves no progress record, so its failure used to vanish
 * with its place: `devkit run -- <command>` was seen while it ran and never seen failed. Its
 * failure is a record of its own, in a folder whose name begins with a dot, because every DevKit
 * installed on the node reads the progress folder strictly and passes over such names.
 */
const FAILURES_DIRECTORY = '.failures';
const MAX_FAILURE_BYTES = 65_536;
const MAX_RETAINED_FAILURES = 64;

const RunFailureFileSchema = z.strictObject({
  schema: z.literal('run-failure/v1'),
  failure: NodeRunFailureSchema,
});

/** A run as its place or its name knows it, whether or not it declared a plan. */
export interface UnplannedRun extends StartedRun {
  readonly startedAt: Date;
}

async function failureFiles(directory: string): Promise<readonly string[]> {
  const names = (await orNullWhenAbsent(() => readdir(directory))) ?? [];
  return names
    .filter((name) => name.endsWith('.json'))
    .map((name) => path.join(directory, name));
}

async function readFailure(file: string): Promise<NodeRunFailure | null> {
  const bytes = await orNullWhenAbsent(() =>
    readBoundedRegularBytes(file, MAX_FAILURE_BYTES, { sharedInode: true }),
  );
  if (bytes === null) return null;
  return RunFailureFileSchema.parse(JSON.parse(new TextDecoder().decode(bytes))).failure;
}

async function sweepFailures(directory: string, nowMs: number): Promise<void> {
  const aged: { file: string; modifiedMs: number }[] = [];
  for (const file of await failureFiles(directory)) {
    const stats = await lstatOrNull(file);
    if (stats) aged.push({ file, modifiedMs: stats.mtimeMs });
  }
  aged.sort((left, right) => right.modifiedMs - left.modifiedMs);
  for (const [index, { file, modifiedMs }] of aged.entries())
    if (index >= MAX_RETAINED_FAILURES || nowMs - modifiedMs > RUN_PROGRESS_RETENTION_MS)
      await orNullWhenAbsent(() => unlink(file));
}

/**
 * Leave the failure of a run for its observers, unless the run declared a plan: then its own
 * progress record says how it ended. Observation never changes the outcome of the run, so a
 * record that cannot be written is said and passed over.
 */
async function recordUnplannedFailure(
  run: UnplannedRun,
  report: (line: string) => void,
  finishedAt: Date = new Date(),
): Promise<void> {
  try {
    if (refusesRealNodeRoot() && (await isHostRunProgressRoot(run.root))) return;
    if ((await lstatOrNull(path.join(run.root, `${run.id}.json`))) !== null) return;
    const modes = runProgressModes(run.visibility);
    const directory = path.join(run.root, FAILURES_DIRECTORY);
    const record = RunFailureFileSchema.parse({
      schema: 'run-failure/v1',
      failure: {
        id: run.id,
        label: run.label,
        kind: run.kind,
        project: run.project,
        cwd: process.cwd(),
        status: 'failed',
        startedAt: run.startedAt.toISOString(),
        finishedAt: finishedAt.toISOString(),
        durationMs: Math.max(0, finishedAt.getTime() - run.startedAt.getTime()),
        actor: run.actor,
      },
    });
    await mkdirExactMode(directory, { mode: modes.directory, recursive: true });
    await writeFileAtomic(
      path.join(directory, `${run.id}.json`),
      `${JSON.stringify(record, null, 2)}\n`,
      { mode: modes.file, durability: 'none' },
    );
    await sweepFailures(directory, finishedAt.getTime());
  } catch (error) {
    report(
      `→ the failure of the run was not recorded: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Failures of runs without a plan within the retention window, oldest first; a broken record is thrown. */
export async function readUnplannedFailures(
  root: string,
  options: { now: () => Date; retentionMs?: number },
): Promise<readonly NodeRunFailure[]> {
  const oldestMs =
    options.now().getTime() - (options.retentionMs ?? RUN_PROGRESS_RETENTION_MS);
  const failures: NodeRunFailure[] = [];
  let files: readonly string[];
  try {
    files = await failureFiles(path.join(root, FAILURES_DIRECTORY));
  } catch (cause) {
    throw new RunProgressReadError(
      'store-unreadable',
      `cannot list ${FAILURES_DIRECTORY}`,
      cause,
    );
  }
  for (const file of files) {
    try {
      const failure = await readFailure(file);
      if (failure && Date.parse(failure.finishedAt) >= oldestMs) failures.push(failure);
    } catch (cause) {
      throw new RunProgressReadError(
        'record-invalid',
        `${FAILURES_DIRECTORY}/${path.basename(file)}: ${cause instanceof Error ? cause.message : String(cause)}`,
        cause,
      );
    }
  }
  return failures.sort((left, right) => left.finishedAt.localeCompare(right.finishedAt));
}

/** Who a run belongs to, without what changes between two attempts of one session. */
function authorKey(actor: Actor | null): readonly (string | null)[] {
  switch (actor?.kind) {
    case 'agent':
      return ['agent', actor.address ?? actor.title ?? actor.harness];
    case 'human':
      return ['human', actor.name];
    case 'ci':
      return ['ci', actor.provider, actor.workflow];
    default:
      return [];
  }
}

function attemptKey(run: Pick<NodeRunFailure, 'project' | 'label' | 'actor'>): string {
  return JSON.stringify([run.project, run.label, authorKey(run.actor)]);
}

/**
 * Forget the failures this run repeats: the same work of the same author that had ended before it
 * began. A failure of a run beside it is not one it repeats, whichever ends first.
 */
async function forgetRepeatedFailures(
  run: UnplannedRun,
  report: (line: string) => void,
): Promise<void> {
  try {
    if (refusesRealNodeRoot() && (await isHostRunProgressRoot(run.root))) return;
    for (const file of await failureFiles(path.join(run.root, FAILURES_DIRECTORY))) {
      // tolerates: a record that cannot be read is the reader's to refuse; this run only forgets its own.
      const failure = await readFailure(file).catch(() => null);
      if (
        failure &&
        attemptKey(failure) === attemptKey(run) &&
        Date.parse(failure.finishedAt) <= run.startedAt.getTime()
      )
        await orNullWhenAbsent(() => unlink(file));
    }
  } catch (error) {
    report(
      `→ earlier failures of the run were not forgotten: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** What a shell reports for a command its operator ended with Ctrl-C. */
const INTERRUPTED_EXIT = 130;

/** Whether an exit code says the command failed; one ended with Ctrl-C did not. */
export function isFailedExit(exitCode: number): boolean {
  return exitCode !== 0 && exitCode !== INTERRUPTED_EXIT;
}

/** The plan the run followed, from the progress record its executor left. */
async function plannedRun(run: UnplannedRun) {
  // tolerates: a progress record that cannot be read is its reader's to refuse; the run is kept without steps.
  const progress = await findRunProgress(run.root, run).catch(() => null);
  if (progress === null) return null;
  const { id, label, project, kind, steps, failedStep, status } = progress;
  /* The place knows who started the run; its plan had the name from it and must not lose it. */
  if (run.actor !== null)
    // tolerates: the name is written again at the next look, a few seconds later.
    await restoreRunProgressActor(run.root, id, run.actor, run.visibility).catch(
      () => {},
    );
  return {
    steps: runTimeSteps(steps),
    failedStep,
    ...(id !== run.id || run.parentId !== null
      ? { as: { id, label, project, kind } }
      : {}),
    ...(id === run.id && (status === 'passed' || status === 'failed')
      ? { ended: status }
      : {}),
  };
}

/**
 * Do the work of a run, keep what it took, tell its failure and say how long it was: an answer the
 * caller calls a failure, or an error. A run that ended by itself, well or not, replaces the failures it
 * repeats. One stopped from outside, by a signal or from the terminal, neither failed nor passed: it is
 * kept as aborted and nothing is said. A run inside another one is a part of it: it is kept, and the
 * outer one is told.
 */
export async function tellingFailure<T>(
  run: UnplannedRun | null,
  options: {
    failed: ((value: T) => boolean) | undefined;
    /** Whether the run was stopped by its operator before it ended. */
    stopped?: () => boolean;
    /** When the work itself began and ended, where `work` also prepares it or cleans up after it. */
    measured?: () => { startedAt: Date; finishedAt: Date } | null;
    report: (line: string) => void;
  },
  work: () => Promise<T>,
): Promise<T> {
  if (run === null) return await work();
  const { report } = options;
  const recorder = await recordRun(run, { planned: () => plannedRun(run), report });
  const ended = async (status: RunTime['status']): Promise<void> => {
    const kept = await recorder.end(status, options.measured?.() ?? null);
    /* Also of a stopped run: a long wait is a reason to stop one. */
    for (const used of run.undeclaredResources?.() ?? [])
      report(`→ ${describeUndeclaredResource(used)}`);
    if (status === 'aborted' || run.parentId !== null) return;
    await forgetRepeatedFailures(run, report);
    if (status === 'failed') await recordUnplannedFailure(run, report);
    const line = kept === null ? null : describeRunTime(kept.runs, run.id);
    if (line !== null) report(`→ ${line}`);
    const flake = kept === null ? null : describeFlake(kept.runs, run.id);
    if (flake !== null) report(`→ ${flake}`);
  };
  try {
    const value = await work();
    if (value === INTERRUPTED_EXIT || options.stopped?.()) await ended('aborted');
    else if (options.failed) await ended(options.failed(value) ? 'failed' : 'passed');
    else await recorder.discard();
    return value;
  } catch (error) {
    await ended(
      error instanceof TerminalCommandSignal || options.stopped?.()
        ? 'aborted'
        : 'failed',
    );
    throw error;
  }
}
