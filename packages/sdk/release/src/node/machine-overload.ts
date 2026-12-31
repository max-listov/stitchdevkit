import { z } from 'zod';
import { errorRecordText } from '../engine/error-record.ts';
import type { MachineAsk } from '../run/admission-place.ts';
import {
  describeCompressor,
  holdByCompressor,
  readCompressorHold,
  STOP_FROM,
} from '../run/compressor-hold.ts';
import { lookAtLoad, readRecentLoad, START_GAP_MS } from '../run/recent-load.ts';
import { measureCompressorShare } from '../system/compressor-segments.ts';
import { measureSwappedOut, measureUsedSwap } from '../system/used-swap.ts';
import { readNodeSettings } from './settings/node-settings.ts';
import { type NodeLoadSnapshot, sampleNodeLoad } from './update/load-budget.ts';

const GIB = 1_024 ** 3;

/** What holds the next run back beside another one, or what of it could not be measured. */
export const MachineStateSchema = z.strictObject({
  status: z.enum(['overloaded', 'unmeasured']),
  /** One line with the figures, their limits and the settings they come from. */
  detail: z.string().min(1),
});
export type MachineState = z.infer<typeof MachineStateSchema>;

interface MachineLimits {
  /** The setting `load-limit`: the load average for each processor. */
  readonly load: number;
  /** The setting `swap-limit`, in GiB: from so much of it on a machine that still writes to swap waits. */
  readonly swap: number;
}

export const readMachineLimits = (policyDirectory: string): MachineLimits =>
  readNodeSettings(policyDirectory, (all) => ({
    load: all['load-limit'],
    swap: all['swap-limit'],
  }));

/** The two meters of the swap; a test answers for them. */
interface SwapMeters {
  readonly usedSwap?: () => Promise<number>;
  readonly swappedOut?: () => Promise<number>;
}

/** Says how much of the room for compressed memory is taken, or `null` on a machine without this figure. */
export type CompressorMeter = () => Promise<number | null>;

/** The meters that start a program on a Mac; a test answers for them. */
export interface MachineMeters extends SwapMeters {
  readonly compressor?: CompressorMeter;
}

/** What the room for compressed memory says of new runs. */
export const NodeCompressorSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('measured'),
    /** How much of the room is taken, from 0 to 1. At 1 macOS stops. */
    share: z.number().min(0),
    /** `beside-none`: only one that is alone starts. `none`: nobody starts, and the newest run is stopped. */
    starts: z.enum(['any', 'beside-none', 'none']),
  }),
  /** Linux, and a Mac whose kernel does not say it. */
  z.strictObject({ status: z.literal('absent') }),
  z.strictObject({ status: z.literal('unmeasured'), detail: z.string().min(1) }),
]);
export type NodeCompressor = z.infer<typeof NodeCompressorSchema>;

/** Not even a run that is alone. */
export const startsNobody = (compressor: NodeCompressor | undefined): boolean =>
  compressor?.status === 'measured' && compressor.starts === 'none';

type CompressorReading =
  | { readonly status: 'measured'; readonly share: number }
  | Exclude<NodeCompressor, { status: 'measured' }>;

async function readCompressor(measure: CompressorMeter): Promise<CompressorReading> {
  try {
    const share = await measure();
    return share === null ? { status: 'absent' } : { status: 'measured', share };
  } catch (error) {
    return {
      status: 'unmeasured',
      detail: `the room for compressed memory could not be measured, so it holds no run back: ${errorRecordText(error)}`,
    };
  }
}

/** The reading with what it means for new runs; `holds` answers whether they wait beside others. */
async function judgeCompressor(
  reading: CompressorReading,
  holds: (share: number) => Promise<boolean>,
): Promise<NodeCompressor> {
  if (reading.status !== 'measured') return reading;
  const { share } = reading;
  const isHeld = await holds(share);
  return {
    ...reading,
    starts: share >= STOP_FROM ? 'none' : isHeld ? 'beside-none' : 'any',
  };
}

/** What the machine is asked; a test answers for it. */
interface MachineProbes extends SwapMeters {
  readonly load?: () => Pick<NodeLoadSnapshot, 'load1' | 'cpus'>;
  /** The load of the last seconds, when an earlier look gives it (`run/recent-load.ts`). */
  readonly recent?: (load1: number) => Promise<number | null>;
  /** Who answers for the swap: a measurement of now, or `recentSwapState` for whoever only shows it. */
  readonly swapState?: typeof measureSwapState;
  readonly compressor?: NodeCompressor;
}

/** What holds the next run back for swap, and what of it could not be measured. */
interface SwapState {
  readonly over: string | null;
  readonly unmeasured: string | null;
}

/** A machine that writes fewer pages a second than this is not short of memory now. */
const SWAPPING_PAGES_A_SECOND = 100;
/** The writing is counted over at least this long, and over the time since the last look when that is longer. */
const SWAPPING_LEAST_MS = 1_000;
/** A look further back says nothing of now. */
const SWAPPING_MOST_MS = 60_000;

/** The last look through each meter: a run that waits asks every few seconds, under the lock of the queue. */
const lastLooks = new WeakMap<() => Promise<number>, { at: number; pages: number }>();

/**
 * Whether the machine writes to swap now. Pages of programs that sleep stay in swap for hours after the memory is
 * free again, so the amount alone would hold the queue on an idle machine.
 */
async function isSwapping(measure: () => Promise<number>): Promise<boolean> {
  const look = async () => {
    const pages = await measure();
    return { at: performance.now(), pages };
  };
  const lastLook = lastLooks.get(measure);
  const sinceLast = lastLook === undefined ? Number.NaN : performance.now() - lastLook.at;
  const before =
    lastLook !== undefined &&
    sinceLast >= SWAPPING_LEAST_MS &&
    sinceLast <= SWAPPING_MOST_MS
      ? lastLook
      : await look().then(async (first) => {
          await Bun.sleep(SWAPPING_LEAST_MS);
          return first;
        });
  const now = await look();
  lastLooks.set(measure, now);
  return (
    (now.pages - before.pages) * 1_000 >= SWAPPING_PAGES_A_SECOND * (now.at - before.at)
  );
}

async function measureSwapState(limit: number, probes: SwapMeters): Promise<SwapState> {
  try {
    const used = await (probes.usedSwap ?? measureUsedSwap)();
    const isOver =
      used >= limit * GIB && (await isSwapping(probes.swappedOut ?? measureSwappedOut));
    return {
      over: isOver
        ? `${(used / GIB).toFixed(1)} GiB of swap used and more is being written, and ${limit} is the most (the setting swap-limit)`
        : null,
      unmeasured: null,
    };
  } catch (error) {
    return {
      over: null,
      unmeasured: `the swap of this machine could not be measured, so it holds no run back: ${errorRecordText(error)}`,
    };
  }
}

/** How long a measurement of the swap is good for a reader who only shows it. */
const RECENT_SWAP_MS = 5_000;

/** The last measurement through each meter, and the one that is being made. */
const recentSwap = new WeakMap<
  () => Promise<number>,
  { limit: number; state: Promise<SwapState>; until: number }
>();

/**
 * The swap as a reader of the queue shows it: one measurement serves everybody in this process for five seconds.
 * On a Mac each one starts a program, and a window that follows the queue asks once a second. An admission does
 * not take this answer: a place is given by what the machine says then.
 */
function recentSwapState(limit: number, probes: SwapMeters): Promise<SwapState> {
  const meter = probes.usedSwap ?? measureUsedSwap;
  const last = recentSwap.get(meter);
  if (last !== undefined && last.limit === limit && performance.now() < last.until)
    return last.state;
  const kept = {
    limit,
    state: measureSwapState(limit, probes),
    until: Number.POSITIVE_INFINITY,
  };
  recentSwap.set(meter, kept);
  /* It ages from its end: a busy machine takes seconds to answer. */
  return kept.state.finally(() => {
    kept.until = performance.now() + RECENT_SWAP_MS;
  });
}

/**
 * Whether the machine has more to do than it can, or `null` when it has room. A limit of 0 asks nothing.
 *
 * The load is the average of a minute and not of a moment: a compiler takes every processor for seconds, and
 * that is no overload. A run that has just started is not in it yet, so the last quarter of the minute is held to
 * the same limit. Swap is asked in two steps: how much of it is used, and at the limit whether the machine
 * still writes to it. The room for compressed memory has no setting: what lies behind it is the end of the machine.
 * What could not be measured is said and holds nobody back: a busy machine is the one that answers late.
 */
export async function machineState(
  limits: MachineLimits,
  probes: MachineProbes = {},
): Promise<MachineState | null> {
  const over: string[] = [];
  const unmeasured: string[] = [];
  const { compressor } = probes;
  if (limits.load > 0) {
    const { load1, cpus } = (probes.load ?? sampleNodeLoad)();
    const most = limits.load * cpus;
    if (load1 >= most)
      over.push(
        `load average ${load1.toFixed(1)}, and ${most} is the most for its ${cpus} processors (the setting load-limit)`,
      );
    else {
      const recent = (await probes.recent?.(load1)) ?? 0;
      if (recent >= most)
        over.push(
          `load average ${load1.toFixed(1)} and rising: ${recent.toFixed(0)} in the last seconds, and ${most} is the most for its ${cpus} processors (the setting load-limit)`,
        );
    }
  }
  if (limits.swap > 0) {
    const swap = await (probes.swapState ?? measureSwapState)(limits.swap, probes);
    if (swap.over !== null) over.push(swap.over);
    if (swap.unmeasured !== null) unmeasured.push(swap.unmeasured);
  }
  if (compressor?.status === 'measured' && compressor.starts !== 'any')
    over.push(describeCompressor(compressor.share));
  if (compressor?.status === 'unmeasured') unmeasured.push(compressor.detail);
  if (over.length > 0)
    return {
      status: 'overloaded',
      detail: `the machine is overloaded: ${over.join('; ')}`,
    };
  return unmeasured.length === 0
    ? null
    : { status: 'unmeasured', detail: unmeasured.join('; ') };
}

/** The last reading of the room for compressed memory through each meter, kept as `recentSwap` is. */
const recentCompressor = new WeakMap<
  CompressorMeter,
  { reading: Promise<CompressorReading>; until: number }
>();

/** The room for compressed memory as a reader of the queue shows it, by a reading up to five seconds old. */
export async function shownCompressor(
  stateRoot: string,
  { compressor: measure = measureCompressorShare }: MachineMeters = {},
): Promise<NodeCompressor> {
  let last = recentCompressor.get(measure);
  if (last === undefined || performance.now() >= last.until) {
    const kept = { reading: readCompressor(measure), until: Number.POSITIVE_INFINITY };
    recentCompressor.set(measure, kept);
    void kept.reading.then(() => {
      kept.until = performance.now() + RECENT_SWAP_MS;
    });
    last = kept;
  }
  return await judgeCompressor(await last.reading, (share) =>
    readCompressorHold(stateRoot, share),
  );
}

/** The machine as a reader of the queue shows it, by a measurement of the swap up to five seconds old. */
export const shownMachineState = (
  stateRoot: string,
  limits: MachineLimits,
  { compressor, ...meters }: SwapMeters & { compressor: NodeCompressor },
): Promise<MachineState | null> =>
  machineState(limits, {
    ...meters,
    compressor,
    recent: (load1) => readRecentLoad(stateRoot, { at: Date.now(), load1 }),
    swapState: recentSwapState,
  });

/**
 * The limits of the machine as one ask for a place meets them, and how much of the room for compressed memory was
 * taken then. `onUnmeasured` hears what could not be measured.
 */
export const machineOverload = (
  { policyDirectory, stateRoot }: { policyDirectory: string; stateRoot: string },
  onUnmeasured?: (what: string, detail: string) => void,
  { compressor: measure = measureCompressorShare, ...meters }: MachineMeters = {},
): {
  readonly limits: Required<MachineAsk>;
  /** `null` when it could not be measured, `undefined` on a machine that has no such figure or when nobody asked. */
  readonly compressorShare: () => number | null | undefined;
} => {
  const limits = readMachineLimits(policyDirectory);
  let share: number | null | undefined;
  let judged: Promise<NodeCompressor> | undefined;
  /* One reading for the whole ask, under the lock of the queue. */
  const compressor = () => {
    judged ??= readCompressor(measure).then((reading) => {
      if (reading.status !== 'absent')
        share = reading.status === 'measured' ? reading.share : null;
      if (reading.status === 'unmeasured') onUnmeasured?.('compressor', reading.detail);
      return judgeCompressor(reading, (at) => holdByCompressor(stateRoot, at));
    });
    return judged;
  };
  const asked: Required<MachineAsk> = {
    machineFull: async () => {
      const now = await compressor();
      return now.status === 'measured' && startsNobody(now)
        ? `the machine is about to run out of compressed memory: ${describeCompressor(now.share)}`
        : null;
    },
    startGapMs: limits.load > 0 ? START_GAP_MS : 0,
    machineBusy: async () => {
      const now = await compressor();
      const state = await machineState(limits, {
        ...meters,
        /* What could not be measured of it is said already. */
        ...(now.status === 'measured' ? { compressor: now } : {}),
        recent: (load1) => lookAtLoad(stateRoot, { at: Date.now(), load1 }),
      });
      if (state?.status === 'overloaded') return state.detail;
      if (state !== null) onUnmeasured?.('swap', state.detail);
      return null;
    },
  };
  return { limits: asked, compressorShare: () => share };
};
