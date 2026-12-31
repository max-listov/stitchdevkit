import { totalmem } from 'node:os';
import path from 'node:path';
import type { RunProgressKind } from '../../../src/run-progress-contract.ts';
import { repositoryAt, runsOfRepository } from '../../../src/run-repository.ts';
import { type RunTime, readRunTimes, usualRunTime } from '../../../src/run-times.ts';
import type { RunBudget } from '../run/envelope-contract.ts';
import { gib } from '../run/memory-turn.ts';
import {
  isLightRun,
  LIGHT_RUN_PROCESSORS,
  usualProcessors,
} from '../run/resource-place.ts';
import { whyLongRun } from '../run/short-place.ts';
import { readNodeSettings } from './settings/node-settings.ts';

/** What the node knows of a run before it asks for a place. */
export interface KnownRun {
  /** How long it usually takes; `null` when too few of its runs are known. */
  readonly usualMs: number | null;
  /** Why it goes as a long one; `null` for one known to be short on a node that keeps places for such runs. */
  readonly whyLong: string | null;
  /** How many places those are (the setting `short-places`). */
  readonly shortPlaces: number;
  /** Its runs took no more than one processor, so with `--needs` it takes the place of its resource. */
  readonly light: boolean;
  /** How many processors its last runs took on average; `null` when none of them was measured. */
  readonly processors: number | null;
  /** From how many a run takes no place for short runs (the setting `short-place-cores`); 0 asks nothing. */
  readonly shortPlaceCores: number;
  /** The most memory its last runs were measured at; `null` when none of them was. */
  readonly memory: MeasuredMemory | null;
}

interface MeasuredMemory {
  /** What the run is counted at: the peak with a margin. */
  readonly bytes: number;
  readonly peakBytes: number;
  /** When the run that had it ended, and of how many it is the most. */
  readonly at: string;
  readonly runs: number;
}

function whyLong(
  runs: readonly RunTime[],
  command: string | undefined,
  shortPlaces: number,
  heavy: boolean,
): string | null {
  if (heavy) return 'it was started with --heavy';
  if (shortPlaces === 0) return 'the setting short-places is 0 on this machine';
  if (command === undefined) return 'its caller did not say what command it runs';
  return whyLongRun(runs, command);
}

/** How many of its last runs say what memory it needs. */
const MEASURED_LAST = 10;
/** A run may need somewhat more than its last ones did, and a sample a second misses the very top. */
const MEMORY_MARGIN = 1.25;

/**
 * The memory the last runs of the command needed at most, or those of its label until one of it was measured.
 * Those that passed say it, and the others only while none of them was measured: one run of broken code took 36 GB
 * where the nine beside it took 10, and every later one waited for that much.
 */
export function measuredMemory(
  runs: readonly RunTime[],
  command: string | undefined,
): MeasuredMemory | null {
  const peaksOf = (some: readonly RunTime[]) => {
    const measured = some.flatMap(({ status, usage, finishedAt: at }) => {
      const peakBytes = usage?.peakMemoryBytes ?? null;
      return peakBytes === null ? [] : [{ peakBytes, at, passed: status === 'passed' }];
    });
    const passed = measured.filter((run) => run.passed);
    return (passed.length > 0 ? passed : measured).slice(-MEASURED_LAST);
  };
  const own = peaksOf(
    runs.filter((run) => command !== undefined && run.command === command),
  );
  const peaks = own.length > 0 ? own : peaksOf(runs);
  const [most] = [...peaks].sort((left, right) => right.peakBytes - left.peakBytes);
  return most === undefined
    ? null
    : {
        bytes: Math.ceil(most.peakBytes * MEMORY_MARGIN),
        peakBytes: most.peakBytes,
        at: most.at,
        runs: peaks.length,
      };
}

/**
 * What the finished runs of the same command say of this one, or those of its label while the command
 * is new. Asked once for a wait, however long it lasts. A caller that names no command is known by its
 * label alone.
 */
export async function knownRun(input: {
  label: string;
  project: string | null;
  command: string | undefined;
  /** Where it is started: the runs of another repository of the project say nothing of it. */
  cwd: string | null;
  /** What it says it is: a build is never light. */
  kind?: RunProgressKind | null;
  /** Its caller says it is heavy (`--heavy`), so it is neither light nor short. */
  heavy?: boolean;
  stateRoot: string;
  policyDirectory: string;
}): Promise<KnownRun> {
  const { label, project, command, heavy = false } = input;
  const [shortPlaces, shortPlaceCores] = readNodeSettings(
    input.policyDirectory,
    (all) => [all['short-places'], all['short-place-cores']] as const,
  );
  const root = path.join(input.stateRoot, 'run-progress');
  // tolerates: a history that cannot be read shows nothing, and such a run waits in turn as every run did.
  const read = await readRunTimes(root, { label, project }).catch(() => null);
  const runs = runsOfRepository(
    read?.runs ?? [],
    input.cwd === null ? null : await repositoryAt(input.cwd),
  );
  const usual =
    usualRunTime(
      runs.filter((run) => command !== undefined && run.command === command),
    ) ?? usualRunTime(runs);
  return {
    usualMs: usual?.durationMs ?? null,
    whyLong: whyLong(runs, command, shortPlaces, heavy),
    shortPlaces,
    light: !heavy && isLightRun(runs, command, input.kind),
    processors: usualProcessors(runs, command),
    shortPlaceCores,
    memory: measuredMemory(runs, command),
  };
}

/**
 * Why a short run takes an ordinary place all the same, or `null`. The place for short runs is one more than
 * the machine was given, so it is for work the processors hardly notice. A third compiler there slowed the two
 * runs beside it. A run that needs a resource and more than one processor is a build that has the resource for
 * itself (`resource-place.ts`), and it waits for an ordinary place too.
 */
export function heavyShortRun(
  known: Pick<KnownRun, 'processors' | 'shortPlaceCores'>,
  needs: readonly string[],
): string | null {
  const { processors, shortPlaceCores } = known;
  if (processors === null || shortPlaceCores === 0) return null;
  const isHeavy =
    processors >= shortPlaceCores ||
    (needs.length > 0 && processors > LIGHT_RUN_PROCESSORS);
  return !isHeavy
    ? null
    : `takes ${processors.toFixed(1)} processors, so it waits for an ordinary place, before the long runs`;
}

/** The part of the machine's memory a run is counted at while none of its runs was measured. */
const UNMEASURED_PART = 1 / 16;
const MIB = 1_024 * 1_024;

/** What a run needs: what its earlier runs were measured at, or that part of the machine until one was. */
const neededBytes = (memory: MeasuredMemory | null, totalBytes: number): number =>
  memory?.bytes ?? Math.ceil(totalBytes * UNMEASURED_PART);

/**
 * The memory a run has to find free, and where the number comes from: what it named, or what its earlier runs
 * took. A number nobody chose is explained, because one run that was measured with the work of others keeps the
 * next ten waiting for memory they do not need.
 */
export function neededMemory(
  needs: { memory: MeasuredMemory | null; memoryMb: number | undefined },
  totalBytes = totalmem(),
): { bytes: number; from: string } {
  const { memory, memoryMb } = needs;
  if (memoryMb !== undefined)
    return { bytes: memoryMb * MIB, from: 'what --memory-mb says' };
  const from =
    memory === null
      ? 'a sixteenth of this machine, because none of its runs was measured'
      : `a quarter more than the ${gib(memory.peakBytes)} of its run that ended ${memory.at}, the most of its last ${memory.runs} measured`;
  return {
    bytes: neededBytes(memory, totalBytes),
    from: `${from}; --memory-mb names another one`,
  };
}

/**
 * What a run is counted at on a node with budgets, for the places and for the stands it may stop. A run
 * that starts beside the ordinary places is counted at what it needs (`known`), because the whole budget
 * never fits beside a holder of another one. The limit of its scope stays the budget: a run that needs more
 * this time is not killed for what its last runs took. One that named its memory is counted at that.
 */
export function promisedBudget(
  known: Pick<KnownRun, 'memory'> | null,
  budget: RunBudget,
  named: number | undefined,
  totalBytes = totalmem(),
): RunBudget {
  if (known === null || named !== undefined) return budget;
  const needed = Math.ceil(neededBytes(known.memory, totalBytes) / MIB);
  return { ...budget, memoryMb: Math.max(1, Math.min(budget.memoryMb, needed)) };
}
