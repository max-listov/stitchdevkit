import { totalmem } from 'node:os';
import path from 'node:path';
import { type RunTime, readRunTimes, usualRunTime } from '../../../src/run-times.ts';
import type { RunBudget } from '../run/envelope-contract.ts';
import {
  type KnownShortRun,
  knownShort,
  type RunLength,
  type ShortRunRequest,
} from '../run/short-place.ts';
import { measureAvailableMemory } from '../system/cgroup-memory.ts';
import { readNodeSettings } from './settings/node-settings.ts';

/** What the node knows of a run before it asks for a place. */
export interface KnownRun {
  /** How long it usually takes; `null` when too few of its runs are known. */
  readonly usualMs: number | null;
  /** What it needs, when it is known to be short and the node keeps places for such runs. */
  readonly short: KnownShortRun | null;
  /** Why it goes as a long one; `null` for a short one. */
  readonly whyLong: string | null;
  /** How many places those are (the setting `short-places`). */
  readonly shortPlaces: number;
}

function lengthOf(
  runs: readonly RunTime[],
  command: string | undefined,
  shortPlaces: number,
): RunLength {
  if (shortPlaces === 0)
    return { short: null, whyLong: 'the setting short-places is 0 on this machine' };
  if (command === undefined)
    return { short: null, whyLong: 'its caller did not say what command it runs' };
  return knownShort(runs, command);
}

/**
 * What the finished runs of the same command say of this one, or those of its label while the command
 * is new. Asked once for a wait, however long it lasts. A caller that names no command is told the usual
 * time alone.
 */
export async function knownRun(input: {
  label: string;
  project: string | null;
  command: string | undefined;
  stateRoot: string;
  policyDirectory: string;
}): Promise<KnownRun> {
  const { label, project, command } = input;
  const shortPlaces = readNodeSettings(
    input.policyDirectory,
    (all) => all['short-places'],
  );
  const root = path.join(input.stateRoot, 'run-progress');
  // tolerates: a history that cannot be read shows nothing, and such a run waits in turn as every run did.
  const read = await readRunTimes(root, { label, project }).catch(() => null);
  const runs = read?.runs ?? [];
  const usual =
    usualRunTime(
      runs.filter((run) => command !== undefined && run.command === command),
    ) ?? usualRunTime(runs);
  return {
    usualMs: usual?.durationMs ?? null,
    ...lengthOf(runs, command, shortPlaces),
    shortPlaces,
  };
}

/** The part of the machine's memory a short run is counted at while none of its runs was measured. */
const UNMEASURED_PART = 1 / 16;
const MIB = 1_024 * 1_024;

/** What a short run needs: what its earlier runs were measured at, or that part of the machine until one was. */
const neededBytes = (known: KnownShortRun, totalBytes: number): number =>
  known.memoryBytes ?? Math.ceil(totalBytes * UNMEASURED_PART);

/**
 * The request of a short run on a node without budgets. Nothing there holds a run to its memory, so it
 * starts when what it needs is free: what it named, or what its earlier runs were measured at, or a
 * sixteenth of the machine's memory until the first of them was.
 */
export function shortRunByItsMemory(
  known: KnownShortRun,
  places: number,
  memoryMb: number | undefined,
  machine: { totalBytes: number; measureAvailable: () => Promise<number> } = {
    totalBytes: totalmem(),
    measureAvailable: measureAvailableMemory,
  },
): ShortRunRequest {
  const bytes =
    memoryMb === undefined ? neededBytes(known, machine.totalBytes) : memoryMb * MIB;
  return {
    places,
    memoryRefusal: async () => {
      const available = await machine.measureAvailable();
      return available >= bytes
        ? null
        : `starts beside the others when its memory fits: available=${available} B; requested=${bytes} B`;
    },
  };
}

/**
 * What a run is counted at on a node with budgets, for the places and for the stands it may stop. A run
 * known to be short is counted at what it needs, because the whole budget never fits beside a holder of
 * another one. The limit of its scope stays the budget: a run that needs more this time is not killed for
 * what its last runs took. One that named its memory is counted at that.
 */
export function promisedBudget(
  known: KnownShortRun | null | undefined,
  budget: RunBudget,
  named: number | undefined,
  totalBytes = totalmem(),
): RunBudget {
  if (!known || named !== undefined) return budget;
  const needed = Math.ceil(neededBytes(known, totalBytes) / MIB);
  return { ...budget, memoryMb: Math.max(1, Math.min(budget.memoryMb, needed)) };
}

/** The request of a short run where every run has a budget: the place is judged by the budgets after it. */
export const shortRunByBudget = (places: number): ShortRunRequest => ({
  places,
  memoryRefusal: async () => null,
});
