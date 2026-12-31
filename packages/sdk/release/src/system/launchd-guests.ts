import type { ProcessRow, ProcessTable } from './process-table.ts';

/*
 * The virtual machines and simulators of a Mac. A run asks for one with a short command, and `launchd` starts
 * it: its processes are not below the run, and a check whose virtual machine took two processors was measured
 * at half of one. So the tree of such a guest is counted with the run that called for it.
 *
 * Which of two runs a guest works for cannot be told from the process table. Both are then counted with it: a run
 * measured too high waits for an ordinary place, and one measured too low overloads the machine.
 */

interface GuestKind {
  /** The process that holds the guest and everything in it. */
  readonly guest: string;
  /** The commands a run calls for such a guest with. */
  readonly callers: ReadonlySet<string>;
}

const GUEST_KINDS: readonly GuestKind[] = [
  { guest: 'launchd_sim', callers: new Set(['simctl', 'xcodebuild']) },
  {
    guest: 'com.apple.Virtualization.VirtualMachine',
    callers: new Set(['tart', 'vfkit', 'lume', 'limactl']),
  },
];

/** `ps` says for how long a process runs in whole seconds. */
const START_SLACK_MS = 1_000;

/** The process among `stop` that this one stands below, or is. */
function above(
  process: ProcessRow,
  processes: ProcessTable,
  stop: (one: ProcessRow) => boolean,
): ProcessRow | null {
  const seen = new Set<number>();
  for (
    let current: ProcessRow | undefined = process;
    current !== undefined && !seen.has(current.pid);
    current = processes.get(current.parent)
  ) {
    if (stop(current)) return current;
    seen.add(current.pid);
  }
  return null;
}

export interface GuestUse {
  /** What the guests took since the run began; what one that ran before it had taken is not of this run. */
  readonly cpuMs: number;
  /** The memory of the guests that were started during the run, now. */
  readonly memoryBytes: number;
}

/** Count the guests of the run whose processes stand below `root`, table by table. */
export function createGuestMeter(run: { root: number; startedAt: number }): {
  see: (processes: ProcessTable, now: number) => GuestUse;
  read: () => GuestUse;
} {
  const called = new Set<GuestKind>();
  /** By guest kind and process: what it had taken before the run, and the most it was seen at. */
  const taken = new Map<GuestKind, Map<number, { before: number; most: number }>>();
  let resident = new Map<GuestKind, number>();
  const read = (): GuestUse => {
    let cpuMs = 0;
    let memoryBytes = 0;
    for (const kind of called) {
      for (const { before, most } of taken.get(kind)?.values() ?? [])
        cpuMs += most - before;
      memoryBytes += resident.get(kind) ?? 0;
    }
    return { cpuMs, memoryBytes };
  };
  return {
    read,
    see: (processes, now) => {
      const isGuest = (one: ProcessRow) =>
        GUEST_KINDS.some(({ guest }) => guest === one.name);
      const isDuringRun = ({ runsMs }: ProcessRow) =>
        runsMs !== null && runsMs <= now - run.startedAt + START_SLACK_MS;
      resident = new Map();
      for (const one of processes.values()) {
        const caller = GUEST_KINDS.find(({ callers }) => callers.has(one.name));
        if (caller && above(one, processes, ({ pid }) => pid === run.root) !== null)
          called.add(caller);
        const guest = above(one, processes, isGuest);
        const kind = GUEST_KINDS.find((known) => known.guest === guest?.name);
        if (guest === null || kind === undefined) continue;
        /* Of another account: macOS says neither its time nor its memory. */
        if (one.cpuMs === null || one.memoryBytes === null) continue;
        const counted = taken.get(kind) ?? new Map();
        taken.set(kind, counted);
        const known = counted.get(one.pid);
        counted.set(one.pid, {
          before: known?.before ?? (isDuringRun(one) ? 0 : one.cpuMs),
          most: Math.max(known?.most ?? 0, one.cpuMs),
        });
        if (isDuringRun(guest))
          resident.set(kind, (resident.get(kind) ?? 0) + one.memoryBytes);
      }
      return read();
    },
  };
}
