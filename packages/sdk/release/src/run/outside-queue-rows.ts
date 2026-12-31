import { listProcessColumns } from '../node/update/process-table.ts';
import { loadDarwinProcessCommand } from '../system/darwin-process-commands.ts';
import {
  type DarwinProcessRow,
  loadDarwinProcessRows,
} from '../system/darwin-process-rows.ts';

/** A process as the account of builds outside the queue needs it. */
export interface CommandRow {
  pid: number;
  parent: number;
  group: number;
  memoryBytes: number;
  cpuSeconds: number;
  command: string;
}

const PROCESS_COLUMNS = 'pid=,ppid=,pgid=,rss=,time=,args=';

/** `[[days-]hours:]minutes:seconds[.hundredths]`, the forms of `ps` on macOS and Linux. */
function cpuSeconds(time: string): number {
  const [days, clock] = time.includes('-') ? time.split('-') : ['0', time];
  return (
    (clock ?? '').split(':').reduce((total, part) => total * 60 + Number(part), 0) +
    Number(days) * 86_400
  );
}

/** The lines of `ps -o pid=,ppid=,pgid=,rss=,time=,args=`. */
export function parseCommandRows(listing: string): Map<number, CommandRow> {
  const rows = new Map<number, CommandRow>();
  for (const line of listing.split('\n')) {
    const match =
      /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+((?:\d+-)?[\d:]+(?:\.\d+)?)\s+(\S.*)$/.exec(
        line,
      );
    if (!match?.[5] || !match[6]) continue;
    const pid = Number(match[1]);
    rows.set(pid, {
      pid,
      parent: Number(match[2]),
      group: Number(match[3]),
      memoryBytes: Number(match[4]) * 1024,
      cpuSeconds: cpuSeconds(match[5]),
      command: match[6],
    });
  }
  return rows;
}

/**
 * The rows macOS gives without `ps`, or `null` when only `ps` can answer: a program of another account that may be
 * a build. macOS keeps its time and its arguments back from everybody but root, and `ps` runs as root.
 */
export function nativeCommandRows(
  processes: Iterable<DarwinProcessRow>,
  commandOf: (pid: number) => string | null,
  mayBuild: (program: string) => boolean,
): Map<number, CommandRow> | null {
  const rows = new Map<number, CommandRow>();
  for (const { pid, parent, group, name, memoryBytes, cpuMs, isEnded } of processes) {
    if (isEnded) continue;
    if (cpuMs === null && mayBuild(name)) return null;
    rows.set(pid, {
      pid,
      parent,
      group,
      memoryBytes: memoryBytes ?? 0,
      cpuSeconds: (cpuMs ?? 0) / 1_000,
      command: (cpuMs === null ? null : commandOf(pid)) ?? name,
    });
  }
  return rows;
}

/**
 * Reads every process with its command line. Each active run asks once a second while it measures, so a Mac is
 * asked in this process: a `ps` of its own for every reading was most of what the wrappers of a busy Mac started.
 */
export async function commandRowsReader(input: {
  mayBuild: (program: string) => boolean;
  signal?: AbortSignal;
}): Promise<() => Promise<Map<number, CommandRow>>> {
  const [processes, commandOf] = await Promise.all([
    loadDarwinProcessRows(),
    loadDarwinProcessCommand(),
  ]);
  return async () =>
    (processes && commandOf
      ? nativeCommandRows(processes().values(), commandOf, input.mayBuild)
      : null) ??
    parseCommandRows(await listProcessColumns(PROCESS_COLUMNS, input.signal));
}
