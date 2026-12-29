import { readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import {
  observeProcessInstance,
  ProcessInstanceSchema,
  probeProcessOwner,
} from 'stitchkit/process';
import { z } from 'zod';
import type { Actor } from './actor.ts';
import { readBoundedRegularBytes } from './bounded-file.ts';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { orNullWhenAbsent } from './fs-presence.ts';
import { parseJsonOrNull } from './json-text.ts';
import type {
  NodeRunProgress,
  RunProgressKind,
  RunProgressVisibility,
} from './run-progress-contract.ts';
import { runProgressModes } from './run-progress-files.ts';
import { isHostRunProgressRoot, refusesRealNodeRoot } from './run-progress-store.ts';
import {
  keepRunTime,
  type OutOfTurnGrant,
  type RunTime,
  RunTimeSchema,
  type RunTimeStep,
  type RunTimesRead,
  readAllRunTimes,
  readRunTimes,
} from './run-times.ts';
import { startRunMeter } from './run-usage.ts';
import { readWorktreeRevision } from './worktree-revision.ts';

/*
 * A run that is killed keeps nothing of itself, and a run stopped by a kill spent as much as one that
 * was let finish. So a run is written down when it starts, `history/runs/open/<id>.json`, and again
 * every few seconds with what it has spent. Its end is a line in the file of its label, and the open
 * record goes; an open record whose process is gone is a run that was killed, told by whoever reads.
 */
const OPEN_DIRECTORY = path.join('history', 'runs', 'open');
const MAX_OPEN_BYTES = 1_048_576;
/** How far from the truth the end of a killed run may be. */
const BEAT_MS = 5_000;

const OpenRunSchema = z.object({
  schema: z.literal('run-open/v1'),
  pid: z.int().positive(),
  process: ProcessInstanceSchema,
  run: RunTimeSchema,
});

/** Names the publication whose stage a command is, for the runs inside it. */
const RELEASE_RUN_ENVIRONMENT = 'DEVKIT_RELEASE_RUN';

/** The environment that ties the runs of a release stage to its publication, by the id of its journal. */
export function releaseRunEnvironment(publicationId: string): Record<string, string> {
  return { [RELEASE_RUN_ENVIRONMENT]: publicationId };
}

/** What the launcher of a run knows of it and nobody can observe. */
export interface RunFacts {
  /** When the code it runs on was taken, for a run on a build made earlier. */
  readonly sourcesAt?: Date;
  /** `false` when its steps are counted by lines that do not say which of them failed. */
  readonly stepsJudged?: false;
  /** The deliveries it is a part of, by id. */
  readonly deliveries?: readonly string[];
}

/** What is known of a run before it starts. */
export interface StartedRun extends RunFacts {
  readonly root: string;
  readonly visibility: RunProgressVisibility;
  readonly id: string;
  /** The run it was started inside. */
  readonly parentId: string | null;
  readonly label: string;
  readonly kind: RunProgressKind | null;
  readonly project: string | null;
  readonly actor: Actor | null;
  readonly task: string | null;
  readonly moreTasks?: readonly string[];
  /** When it asked for its place; `null` for a run that takes none. */
  readonly queuedAt: Date | null;
  /** What it waited for until it got that place. */
  readonly waited?: RunTime['waited'];
  /** The environment it was started with, which names the release it is a stage of. */
  readonly environment: Readonly<Record<string, string | undefined>>;
  /** The directory whose code it runs on. */
  readonly cwd: string | null;
  /** The scope it lives in, when it has one of its own. */
  readonly scopeUnit: string | null;
  /** The word it started out of turn by, when it did. */
  readonly outOfTurn?: OutOfTurnGrant | null;
  /** The digest of its command, when it is one command. */
  readonly command?: string | null;
  readonly shortPlace?: boolean;
  /** The shared resources it was seen using and did not declare, so far. */
  readonly undeclaredResources?: () => RunTime['undeclaredResources'];
}

/** The plan a run followed, when it declared one: its own record says the steps. */
interface PlannedRun extends Pick<RunTime, 'steps' | 'failedStep'> {
  /** The name the plan is kept under, when it is not the one of the run. */
  readonly as?: Pick<RunTime, 'id' | 'label' | 'project' | 'kind'>;
}

export interface RunRecorder {
  /** Keep the run as it ended and answer with the runs of its label; `null` when it is not observed. */
  end(
    status: RunTime['status'],
    measured?: { startedAt: Date; finishedAt: Date } | null,
  ): Promise<RunTimesRead | null>;
  /** The run ended and nobody can say how: it leaves no record. */
  discard(): Promise<void>;
}

const NOT_RECORDED: RunRecorder = { end: async () => null, discard: async () => {} };

/** The steps of a progress record, as a finished run keeps them. */
export function runTimeSteps(steps: NodeRunProgress['steps']): RunTimeStep[] {
  return steps.map(({ name, wave, status, startedAt, finishedAt, durationMs }) => ({
    name,
    wave,
    status,
    startedAt,
    finishedAt,
    durationMs,
  }));
}

async function openRuns(
  root: string,
): Promise<{ file: string; open: z.infer<typeof OpenRunSchema> }[]> {
  const directory = path.join(root, OPEN_DIRECTORY);
  const names = (await orNullWhenAbsent(() => readdir(directory))) ?? [];
  const read = await Promise.all(
    names
      .filter((name) => name.endsWith('.json'))
      .map(async (name) => {
        const file = path.join(directory, name);
        const bytes = await orNullWhenAbsent(() =>
          readBoundedRegularBytes(file, MAX_OPEN_BYTES, { sharedInode: true }),
        );
        const open = OpenRunSchema.safeParse(
          bytes === null ? null : parseJsonOrNull(new TextDecoder().decode(bytes)),
        );
        return open.success ? [{ file, open: open.data }] : [];
      }),
  );
  return read.flat();
}

/** The runs whose process is gone and that nobody has kept: they were killed. */
async function killedRuns(root: string): Promise<{ file: string; run: RunTime }[]> {
  const killed: { file: string; run: RunTime }[] = [];
  for (const { file, open } of await openRuns(root)) {
    // tolerates: a process that cannot be asked about; its run is still open and is not told as killed.
    const owner = await probeProcessOwner(open.pid, open.process).catch(() => null);
    if (owner?.liveness !== 'gone') continue;
    killed.push({ file, run: open.run });
  }
  return killed;
}

/** The runs that go on, as if they were stopped at `now`. */
export async function readLiveRuns(root: string, now: Date): Promise<RunTime[]> {
  const live: RunTime[] = [];
  for (const { open } of await openRuns(root)) {
    // tolerates: a process that cannot be asked about; its record is still open, and an ended run has none.
    const owner = await probeProcessOwner(open.pid, open.process).catch(() => null);
    if (owner?.liveness === 'gone') continue;
    const { run } = open;
    const durationMs = Math.max(0, now.getTime() - Date.parse(run.startedAt));
    live.push({ ...run, finishedAt: now.toISOString(), durationMs });
  }
  return live;
}

/** Give every killed run its line. Two that come at once: the one that removes the record keeps it. */
async function keepKilledRuns(
  root: string,
  visibility: RunProgressVisibility,
): Promise<void> {
  for (const { file, run } of await killedRuns(root)) {
    const { runs } = await readRunTimes(root, run);
    const mine = await orNullWhenAbsent(async () => {
      await unlink(file);
      return true;
    });
    if (mine && !runs.some(({ id }) => id === run.id))
      await keepRunTime(root, run, visibility);
  }
}

/**
 * The kept runs of one label or of every one, the killed ones among them. Reading changes nothing:
 * a killed run gets its line when the next run of the node starts.
 */
export async function readRuns(
  root: string,
  selected: { key?: { label: string; project: string | null }; since?: Date },
): Promise<RunTimesRead[]> {
  const { key, since } = selected;
  const reads = key
    ? [await readRunTimes(root, key)]
    : await readAllRunTimes(root, since);
  for (const { run } of await killedRuns(root)) {
    if (key && (run.label !== key.label || run.project !== key.project)) continue;
    const at = reads.findIndex(({ runs: [first] }) =>
      first === undefined
        ? key !== undefined
        : first.label === run.label && first.project === run.project,
    );
    const { runs, unreadable, full } = reads[at] ?? {
      runs: [],
      unreadable: 0,
      full: false,
    };
    if (runs.some(({ id }) => id === run.id)) continue;
    const merged = {
      runs: [...runs, run].sort((left, right) =>
        left.finishedAt.localeCompare(right.finishedAt),
      ),
      unreadable,
      full,
    };
    if (at === -1) reads.push(merged);
    else reads[at] = merged;
  }
  return reads;
}

/**
 * Write a run down as it starts, and keep it when it ends, with what it spent and the code it ran on.
 * Observation never changes the outcome of the run: a record that cannot be written is said and
 * passed over.
 */
export async function recordRun(
  run: StartedRun,
  options: {
    /** The plan of the run as it stands now, `null` for a run that declared none. */
    planned: () => Promise<PlannedRun | null>;
    report: (line: string) => void;
    /** This process is the run: its own CPU time is a part of what the run spent. */
    own?: true;
    now?: () => Date;
  },
): Promise<RunRecorder> {
  const now = options.now ?? (() => new Date());
  const said = (error: unknown): null => {
    options.report(
      `→ the time of the run was not kept: ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  };
  const { root, visibility } = run;
  if (refusesRealNodeRoot() && (await isHostRunProgressRoot(root))) return NOT_RECORDED;
  const began = now();
  const release = z.uuid().safeParse(run.environment[RELEASE_RUN_ENVIRONMENT]);
  const meter = await startRunMeter({
    unit: run.scopeUnit,
    own: options.own ?? false,
  });
  const revision = run.cwd === null ? null : readWorktreeRevision(run.cwd);
  const recordAt = async (
    status: RunTime['status'],
    startedAt: Date,
    finishedAt: Date,
    known: Pick<RunTime, 'revision'>,
  ): Promise<RunTime> => {
    const usage = meter.read();
    const planned = await options.planned();
    return {
      schema: 'run-time/v1',
      id: run.id,
      parentId: run.parentId,
      releaseId: release.success ? release.data : null,
      label: run.label,
      project: run.project,
      cwd: run.cwd,
      kind: run.kind,
      status,
      actor: run.actor,
      task: run.task,
      moreTasks: [...(run.moreTasks ?? [])],
      deliveries: [...(run.deliveries ?? [])],
      queuedAt: run.queuedAt?.toISOString() ?? null,
      waited: run.waited ?? null,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: Math.max(0, finishedAt.getTime() - startedAt.getTime()),
      failedStep: status === 'failed' ? (planned?.failedStep ?? null) : null,
      steps: planned?.steps ?? [],
      usage,
      command: run.command ?? null,
      shortPlace: run.shortPlace ?? false,
      outOfTurn: run.outOfTurn ?? null,
      undeclaredResources: run.undeclaredResources?.() ?? null,
      sourcesAt: run.sourcesAt?.toISOString() ?? null,
      stepsJudged: run.stepsJudged ?? true,
      ...planned?.as,
      ...known,
    };
  };
  const file = path.join(root, OPEN_DIRECTORY, `${run.id}.json`);
  const modes = runProgressModes(visibility);
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let beat: Promise<void> = Promise.resolve();
  let knownRevision: RunTime['revision'] = null;
  const open = async (owner: z.infer<typeof ProcessInstanceSchema>): Promise<void> => {
    if (closed) return;
    const record = OpenRunSchema.parse({
      schema: 'run-open/v1',
      pid: process.pid,
      process: owner,
      run: await recordAt('aborted', began, now(), { revision: knownRevision }),
    });
    await writeFileAtomic(file, `${JSON.stringify(record)}\n`, {
      mode: visibility === 'group' ? 0o660 : modes.file,
      durability: 'none',
    });
    timer = setTimeout(() => {
      beat = open(owner)
        .catch(said)
        .then(() => {});
    }, BEAT_MS);
    timer.unref();
  };
  try {
    const owner = await observeProcessInstance(process.pid);
    if (owner.state === 'observed') {
      await mkdirExactMode(path.dirname(file), {
        mode: modes.directory,
        recursive: true,
      });
      await open(owner.instance);
    }
  } catch (error) {
    said(error);
  }
  void revision?.then((value) => {
    knownRevision = value;
  });
  const maintenance = keepKilledRuns(root, visibility).catch(said);
  const close = async (): Promise<void> => {
    closed = true;
    clearTimeout(timer);
    meter.stop();
    await beat;
    await maintenance;
    await orNullWhenAbsent(() => unlink(file));
  };
  return {
    async end(status, measured) {
      try {
        const { startedAt, finishedAt } = measured ?? {
          startedAt: began,
          finishedAt: now(),
        };
        const record = await recordAt(status, startedAt, finishedAt, {
          revision: await revision,
        });
        return await keepRunTime(root, record, visibility);
      } catch (error) {
        return said(error);
      } finally {
        await close().catch(said);
      }
    },
    discard: () =>
      close()
        .catch(said)
        .then(() => {}),
  };
}
