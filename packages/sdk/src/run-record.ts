import { readdir, rm, unlink } from 'node:fs/promises';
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
import { acquireFileLease, type FileLease, probeFileLease } from './lease-file.ts';
import {
  appendRunChange,
  appendRunEnd,
  changedRun,
  changesOfRun,
} from './run-changes.ts';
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
 * Beside the record lies a lease (`<id>.lock`), which the kernel gives back at the moment the process ends.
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
  readonly resourcePlace?: boolean;
  /** The shared resources it was seen using and did not declare, so far. */
  readonly undeclaredResources?: () => RunTime['undeclaredResources'];
  /** How much of the room for compressed memory was taken, so far. */
  readonly compressedMemory?: () => RunTime['compressedMemory'];
}

/** The plan a run followed, when it declared one: its own record says the steps. */
interface PlannedRun extends Pick<RunTime, 'steps' | 'failedStep'> {
  /** The name the plan is kept under, when it is not the one of the run. */
  readonly as?: Pick<RunTime, 'id' | 'label' | 'project' | 'kind'>;
  /** How the plan ended, when it did and stands under the id of the run. */
  readonly ended?: 'passed' | 'failed';
}

export interface RunRecorder {
  /** Keep the run as it ended and answer with the runs of its label; `null` when it is not observed. */
  end(
    status: RunTime['status'],
    measured?: { startedAt: Date; finishedAt: Date } | null,
  ): Promise<RunTimesRead | null>;
  /** The run ended and its launcher cannot say how: it is kept as its plan ended, or not at all. */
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

interface OpenRun {
  readonly file: string;
  readonly open: z.infer<typeof OpenRunSchema>;
}

async function openRunFiles(root: string): Promise<string[]> {
  const directory = path.join(root, OPEN_DIRECTORY);
  return ((await orNullWhenAbsent(() => readdir(directory))) ?? [])
    .filter((name) => name.endsWith('.json'))
    .map((name) => path.join(directory, name));
}

const leaseFileOf = (openFile: string): string =>
  `${openFile.slice(0, -'.json'.length)}.lock`;

async function readOpenRuns(files: readonly string[]): Promise<OpenRun[]> {
  const read = await Promise.all(
    files.map(async (file) => {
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

const openRuns = async (root: string): Promise<OpenRun[]> =>
  readOpenRuns(await openRunFiles(root));

/** Whether the process of an open run is gone. A run of an earlier DevKit has no lease, and its process is asked. */
async function isAbandoned({ file, open }: OpenRun): Promise<boolean> {
  const lease = await probeFileLease(leaseFileOf(file));
  if (lease !== 'absent') return lease === 'released';
  return (await probeProcessOwner(open.pid, open.process)).liveness === 'gone';
}

/** The runs whose process is gone and that nobody has kept: they were killed. */
async function killedRuns(root: string): Promise<{ file: string; run: RunTime }[]> {
  const killed: { file: string; run: RunTime }[] = [];
  for (const one of await openRuns(root)) {
    // tolerates: a process that cannot be asked about; its run is still open and is not told as killed.
    if (await isAbandoned(one).catch(() => false))
      killed.push({ file: one.file, run: one.open.run });
  }
  return killed;
}

/** The runs that go on, as if they were stopped at `now`. */
export async function readLiveRuns(root: string, now: Date): Promise<RunTime[]> {
  const live: RunTime[] = [];
  for (const one of await openRuns(root)) {
    // tolerates: a process that cannot be asked about; its record is still open, and an ended run has none.
    if (await isAbandoned(one).catch(() => false)) continue;
    const { run } = one.open;
    const durationMs = Math.max(0, now.getTime() - Date.parse(run.startedAt));
    live.push({ ...run, finishedAt: now.toISOString(), durationMs });
  }
  return live;
}

/** Whether a living process holds this run open and will keep it when it ends. */
export async function isKeptByItsHolder(root: string, id: string): Promise<boolean> {
  const holder = (await openRuns(root)).find(({ open }) => open.run.id === id);
  return holder !== undefined && !(await isAbandoned(holder));
}

/** Give every killed run its line and tell its end. Two that come at once: the one that removes the record does it. */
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
    await rm(leaseFileOf(file), { force: true });
    if (!mine) continue;
    const kept = runs.find(({ id }) => id === run.id);
    if (kept === undefined) await keepRunTime(root, run, visibility);
    /* It may have been killed after its line was kept, before or after its end was told. */
    const told =
      kept === undefined ? [] : await changesOfRun(root, run.id, new Date(run.startedAt));
    if (!told.includes('finished')) await appendRunEnd(root, kept ?? run, visibility);
  }
}

/**
 * Keep the runs that were killed, and answer how many go on. `leased`: ask only the kernel, which costs
 * nothing, and leave out the runs of an earlier DevKit, for each of which macOS starts a `ps`.
 */
export async function settleKilledRuns(
  root: string,
  visibility: RunProgressVisibility,
  asked: 'every' | 'leased',
): Promise<number> {
  const files = await openRunFiles(root);
  const leases = await Promise.all(
    files.map((file) => probeFileLease(leaseFileOf(file))),
  );
  if (leases.includes('released') || (asked === 'every' && leases.includes('absent')))
    await keepKilledRuns(root, visibility);
  return leases.filter((lease) => lease !== 'released').length;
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
    const compressedMemory = run.compressedMemory?.();
    const planned = await options.planned();
    return {
      schema: 'run-time/v1',
      id: run.id,
      parentId: run.parentId,
      releaseId: release.success ? release.data : null,
      label: run.label,
      project: run.project,
      cwd: run.cwd,
      repository: null,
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
      ...(run.resourcePlace ? { resourcePlace: true } : {}),
      outOfTurn: run.outOfTurn ?? null,
      undeclaredResources: run.undeclaredResources?.() ?? null,
      ...(compressedMemory === undefined ? {} : { compressedMemory }),
      sourcesAt: run.sourcesAt?.toISOString() ?? null,
      stepsJudged: run.stepsJudged ?? true,
      ...planned?.as,
      ...known,
    };
  };
  const file = path.join(root, OPEN_DIRECTORY, `${run.id}.json`);
  const modes = runProgressModes(visibility);
  let lease: FileLease | null = null;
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
      /* Before the record, so that a record without a lease is one of an earlier DevKit, or of Node. */
      if (typeof Bun !== 'undefined')
        lease = await acquireFileLease(leaseFileOf(file), {
          busyPrefix: 'run-record-lease-busy',
          directoryMode: modes.directory,
          mode: modes.file,
        });
      await open(owner.instance);
    }
    await appendRunChange(
      root,
      { ...changedRun(run), type: 'started', startedAt: began.toISOString() },
      visibility,
    );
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
    await lease?.release();
  };
  const tellEnd = (ended: Parameters<typeof appendRunEnd>[1]) =>
    appendRunEnd(root, ended, visibility).catch(said);
  const end: RunRecorder['end'] = async (status, measured) => {
    try {
      const { startedAt, finishedAt } = measured ?? {
        startedAt: began,
        finishedAt: now(),
      };
      const record = await recordAt(status, startedAt, finishedAt, {
        revision: await revision,
      });
      const kept = await keepRunTime(root, record, visibility).catch(said);
      /* A plan of an earlier DevKit has a name of its own, and the run was told of by this one. */
      await tellEnd({ ...record, id: run.id });
      return kept;
    } catch (error) {
      return said(error);
    } finally {
      await close().catch(said);
    }
  };
  return {
    end,
    async discard() {
      const plan = await options.planned().catch(said);
      if (plan?.ended) {
        await end(plan.ended);
        return;
      }
      const ended = await recordAt('aborted', began, now(), { revision: null }).catch(
        said,
      );
      if (ended !== null) await tellEnd({ ...ended, id: run.id, status: null });
      await close().catch(said);
    },
  };
}
