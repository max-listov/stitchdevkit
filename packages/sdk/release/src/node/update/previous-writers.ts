import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { sleepAbortable } from '../../../../src/abortable-sleep.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import { RELEASE_VERSION_PATTERN } from '../../../../src/release-version.ts';
import {
  defaultProcessTable,
  PROCESS_TABLE_READ_BUDGET_MS,
  type ProcessRecord,
  type ProcessTableReader,
  ProcessTableUnreadable,
} from './process-table.ts';
import { NodeUpdateRefusal } from './refusal.ts';

/** How long a generation switch waits for the previous generation's processes to leave. */
const PREVIOUS_WRITERS_DRAIN_MS = 60_000;
const PREVIOUS_WRITERS_POLL_MS = 500;
/**
 * The longest the switch waits for the previous generation: the drain and the reading that ends
 * it. A function, because the process table's module may still be loading when this one is.
 */
export function previousWritersBudgetMs(): number {
  return (
    PREVIOUS_WRITERS_DRAIN_MS + PREVIOUS_WRITERS_POLL_MS + PROCESS_TABLE_READ_BUDGET_MS
  );
}
/** Pids named in a refusal's result text; the log carries all of them. */
const NAMED_PIDS = 8;

export interface PreviousWritersOptions {
  /** Where the processes are read from; the platform's table when absent. */
  processTable?: ProcessTableReader;
  drainMs?: number;
  pollMs?: number;
}

/** The library root as spelled and as the kernel resolves it; a process's path may use either. */
async function libraryRoots(libraryRoot: string): Promise<string[]> {
  const spelled = path.resolve(libraryRoot);
  try {
    return [...new Set([spelled, await realpath(spelled)])];
  } catch (error) {
    if (isMissing(error)) return [spelled];
    throw error;
  }
}

/**
 * Whether a path lies in a generation directory other than the target's. Judged by the path,
 * not by what is on disk: a process can outlive the generation directory it runs from.
 */
function inPreviousGeneration(
  roots: readonly string[],
  targetVersion: string,
  candidate: string,
): boolean {
  return roots.some((root) => {
    if (!candidate.startsWith(`${root}${path.sep}`)) return false;
    const generation = candidate.slice(root.length + 1).split(path.sep)[0] ?? '';
    return RELEASE_VERSION_PATTERN.test(generation) && generation !== targetVersion;
  });
}

/**
 * Whether a command line names a path in a generation other than the target's. The line joins
 * the arguments by spaces and a path may hold spaces of its own (`Application Support`), so it is
 * not split: a path counts where the root starts the line or follows a space, and the generation
 * is what follows the root up to the next separator or space. The judgement leans to a writer:
 * an argument whose text merely contains ` <root>/<version>` is counted too.
 */
function lineInPreviousGeneration(
  roots: readonly string[],
  targetVersion: string,
  line: string,
): boolean {
  return roots.some((root) => {
    const prefix = `${root}${path.sep}`;
    for (let at = line.indexOf(prefix); at !== -1; at = line.indexOf(prefix, at + 1)) {
      if (at > 0 && line[at - 1] !== ' ') continue;
      const generation = /^[^/ ]*/.exec(line.slice(at + prefix.length))?.[0] ?? '';
      if (RELEASE_VERSION_PATTERN.test(generation) && generation !== targetVersion)
        return true;
    }
    return false;
  });
}

/** This process and everything that started it: the updater is not a writer it waits for. */
function lineage(table: readonly ProcessRecord[], pid: number): Set<number> {
  const byPid = new Map(table.map((record) => [record.pid, record]));
  const chain = new Set<number>();
  for (
    let next = byPid.get(pid);
    next && !chain.has(next.pid);
    next = byPid.get(next.ppid)
  )
    chain.add(next.pid);
  return chain;
}

/**
 * The processes whose executable or arguments lie in a generation the node is leaving.
 *
 * The updater and its ancestors are not counted, and neither is the resident read service:
 * the installer restarts that service itself once the switch has happened. Any other process of
 * a previous generation, whatever it is doing, may hold a node-state lock under a protocol the
 * new generation does not share.
 */
export async function readPreviousGenerationWriters(input: {
  libraryRoot: string;
  targetVersion: string;
  processTable: ProcessTableReader;
  selfPid?: number;
  signal?: AbortSignal;
}): Promise<ProcessRecord[]> {
  input.signal?.throwIfAborted();
  const roots = await libraryRoots(input.libraryRoot);
  const table = await input.processTable(input.signal);
  const own = lineage(table, input.selfPid ?? process.pid);
  return table.filter(
    (record) =>
      !own.has(record.pid) &&
      !record.residentService &&
      ((record.executable !== null &&
        inPreviousGeneration(roots, input.targetVersion, record.executable)) ||
        record.argv.some((argument) =>
          inPreviousGeneration(roots, input.targetVersion, argument),
        ) ||
        (record.commandLine !== null &&
          lineInPreviousGeneration(roots, input.targetVersion, record.commandLine))),
  );
}

function aliveRefusal(writers: readonly ProcessRecord[]): NodeUpdateRefusal {
  const pids = writers.map((writer) => writer.pid);
  return new NodeUpdateRefusal('previous-writers-alive', {
    qualifier: `pids-${pids.slice(0, NAMED_PIDS).join('-')}`,
    cause: new Error(
      writers
        .map(
          (writer) =>
            `pid ${writer.pid} ${writer.executable ?? '?'}: ${writer.commandLine ?? writer.argv.join(' ')}`,
        )
        .join('\n'),
    ),
  });
}

/**
 * Admits a generation to the node's resources only once the previous generation has none of its
 * own processes left. A process that exits within the bound lets the switch proceed; one that
 * outlives it, or a process table that cannot be read, refuses before anything has switched.
 */
export async function awaitPreviousGenerationQuiescence(
  input: {
    libraryRoot: string;
    targetVersion: string;
    platform: NodeJS.Platform;
    signal?: AbortSignal;
  } & PreviousWritersOptions,
): Promise<void> {
  const processTable = input.processTable ?? defaultProcessTable(input.platform);
  const deadline = performance.now() + (input.drainMs ?? PREVIOUS_WRITERS_DRAIN_MS);
  for (;;) {
    input.signal?.throwIfAborted();
    let writers: ProcessRecord[];
    try {
      writers = await readPreviousGenerationWriters({
        libraryRoot: input.libraryRoot,
        targetVersion: input.targetVersion,
        processTable,
        ...(input.signal ? { signal: input.signal } : {}),
      });
    } catch (error) {
      if (error instanceof ProcessTableUnreadable)
        throw new NodeUpdateRefusal('previous-writers-unmeasurable', { cause: error });
      throw error;
    }
    if (writers.length === 0) return;
    if (performance.now() >= deadline) throw aliveRefusal(writers);
    await sleepAbortable(input.pollMs ?? PREVIOUS_WRITERS_POLL_MS, input.signal);
  }
}
