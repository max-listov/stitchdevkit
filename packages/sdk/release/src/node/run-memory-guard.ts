import { gib } from '../run/memory-turn.ts';
import {
  type ProcessRow,
  type ProcessTable,
  readProcessTable,
} from '../system/process-table.ts';
import { rootOfProcess } from '../system/process-tree-memory.ts';

/*
 * The limit of a run on a Mac. A run in a scope is held by its cgroup, and macOS has none: `taskpolicy -m` holds one
 * process, and what that process starts is free of it. So the whole tree of the run is weighed once a second, and all
 * of it is ended when it holds more than it may. One run of broken code took 36 GB of a Mac people were working on.
 *
 * A virtual machine or a simulator is not weighed here: `launchd` starts it, and which of two runs it works for is
 * not known. A run is not stopped for the memory of another.
 */

const LOOK_MS = 1_000;

/**
 * How much the processes of a run may hold: the setting of the machine, or what the run says it needs when that is
 * more. `null`: nothing stops it here.
 */
export const runTreeLimit = (run: {
  limitGib: number;
  memoryMb: number | undefined;
  platform?: NodeJS.Platform;
}): number | null =>
  (run.platform ?? process.platform) !== 'darwin' || run.limitGib === 0
    ? null
    : Math.max(run.limitGib * 1_024 ** 3, (run.memoryMb ?? 0) * 1_024 ** 2);

interface RunMemoryGuard {
  stop: () => void;
}

const heaviest = (tree: readonly ProcessRow[]): ProcessRow | undefined =>
  [...tree].sort((left, right) => (right.memoryBytes ?? 0) - (left.memoryBytes ?? 0))[0];

/** Ended already, or of another account: neither stops the others from being ended. */
export function endProcess(pid: number): void {
  try {
    process.kill(pid, 'SIGKILL');
  } catch (error) {
    // tolerates: a process that ended since it was read, and one started through sudo.
    if (!(error instanceof Error && 'code' in error)) throw error;
  }
}

/** Everything `root` started, directly or through others, without itself. */
export function processesBelow(table: ProcessTable, root: number): ProcessRow[] {
  const parents = new Map([...table.values()].map(({ pid, parent }) => [pid, parent]));
  const roots = new Set([root]);
  return [...table.values()].filter(
    ({ pid }) => pid !== root && rootOfProcess(pid, roots, parents) !== null,
  );
}

/** End everything below `root` once it holds more than `limitBytes`, and say so. `root` itself goes on; without a limit nothing is read. */
export function guardRunMemory(input: {
  root: number;
  limitBytes: number | undefined;
  report: (line: string) => void;
  readTable?: (() => Promise<ProcessTable>) | undefined;
}): RunMemoryGuard {
  const { root, limitBytes, report, readTable = readProcessTable } = input;
  if (limitBytes === undefined) return { stop: () => {} };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let isSaid = false;
  const look = async (): Promise<void> => {
    const table = await readTable();
    if (stopped) return;
    const tree = processesBelow(table, root);
    const bytes = tree.reduce((total, one) => total + (one.memoryBytes ?? 0), 0);
    if (bytes <= limitBytes) return;
    const largest = heaviest(tree);
    if (!isSaid)
      report(
        `run-memory-exceeded: the run was stopped, because its processes held ${gib(bytes)} and may hold ${gib(limitBytes)} (the setting run-memory-limit, or --memory-mb when it names more)${largest === undefined ? '' : `; the largest was ${largest.name}, PID ${largest.pid}, with ${gib(largest.memoryBytes ?? 0)}`}`,
      );
    isSaid = true;
    for (const { pid } of tree) endProcess(pid);
  };
  let isUnreadSaid = false;
  /* The next look reads it again; a limit nobody holds is said, once. */
  const unread = (error: unknown): void => {
    if (!isUnreadSaid && !stopped)
      report(
        `→ the memory of the run could not be read, so its limit does not hold until it can: ${error instanceof Error ? error.message : String(error)}`,
      );
    isUnreadSaid = true;
  };
  const again = (): void => {
    timer = setTimeout(() => {
      void look()
        .catch(unread)
        .then(() => {
          if (!stopped) again();
        });
    }, LOOK_MS);
    timer.unref();
  };
  again();
  return {
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
