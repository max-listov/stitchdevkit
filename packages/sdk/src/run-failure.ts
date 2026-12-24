import { readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import type { Actor } from './actor.ts';
import { readBoundedRegularBytes } from './bounded-file.ts';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { lstatOrNull, orNullWhenAbsent } from './fs-presence.ts';
import { type NodeRunFailure, NodeRunFailureSchema } from './run-failure-contract.ts';
import {
  RUN_PROGRESS_RETENTION_MS,
  type RunProgressVisibility,
} from './run-progress-contract.ts';
import { RunProgressReadError, runProgressModes } from './run-progress-files.ts';
import { isHostRunProgressRoot, refusesRealNodeRoot } from './run-progress-store.ts';
import { describeRunTime, keepRunTime, readRunTimes } from './run-times.ts';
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

export interface UnplannedRun {
  readonly root: string;
  readonly visibility: RunProgressVisibility;
  readonly id: string;
  readonly label: string;
  readonly kind: NodeRunFailure['kind'];
  readonly project: string | null;
  readonly actor: Actor | null;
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

/**
 * Say how long the run took beside how long it usually takes. A run that declared a plan has kept its
 * time with its steps; any other is kept here, whole.
 */
async function tellRunTime(
  run: UnplannedRun,
  failed: boolean,
  report: (line: string) => void,
  measured: { startedAt: Date; finishedAt: Date } | null,
): Promise<void> {
  const { startedAt, finishedAt } = measured ?? {
    startedAt: run.startedAt,
    finishedAt: new Date(),
  };
  try {
    if (refusesRealNodeRoot() && (await isHostRunProgressRoot(run.root))) return;
    let { runs } = await readRunTimes(run.root, run);
    if (!runs.some(({ id }) => id === run.id))
      ({ runs } = await keepRunTime(
        run.root,
        {
          schema: 'run-time/v1',
          id: run.id,
          label: run.label,
          project: run.project,
          kind: run.kind,
          status: failed ? 'failed' : 'passed',
          startedAt: startedAt.toISOString(),
          finishedAt: finishedAt.toISOString(),
          durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
          failedStep: null,
          steps: [],
        },
        run.visibility,
      ));
    const line = describeRunTime(runs, run.id);
    if (line !== null) report(`→ ${line}`);
  } catch (error) {
    report(
      `→ the time of the run was not kept: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** What a shell reports for a command its operator ended with Ctrl-C. */
const INTERRUPTED_EXIT = 130;

/** Whether an exit code says the command failed; one ended with Ctrl-C did not. */
export function isFailedExit(exitCode: number): boolean {
  return exitCode !== 0 && exitCode !== INTERRUPTED_EXIT;
}

/**
 * Do the work of a run, tell its failure and say how long it took: an answer the caller calls a failure, or an error.
 * A run that ended by itself, well or not, replaces the failures it repeats. One stopped from
 * outside, by a signal or from the terminal, neither failed nor passed and changes nothing.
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
  try {
    const value = await work();
    if (options.failed && value !== INTERRUPTED_EXIT && !options.stopped?.()) {
      await forgetRepeatedFailures(run, options.report);
      const failed = options.failed(value);
      if (failed) await recordUnplannedFailure(run, options.report);
      await tellRunTime(run, failed, options.report, options.measured?.() ?? null);
    }
    return value;
  } catch (error) {
    if (!(error instanceof TerminalCommandSignal) && !options.stopped?.()) {
      await forgetRepeatedFailures(run, options.report);
      await recordUnplannedFailure(run, options.report);
      await tellRunTime(run, true, options.report, options.measured?.() ?? null);
    }
    throw error;
  }
}
