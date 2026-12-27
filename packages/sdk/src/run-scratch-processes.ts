import { readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import { sleepAbortable } from './abortable-sleep.ts';
import { presenceOfSync } from './fs-presence.ts';
import { errnoCodeOf } from './os-errno.ts';
import { type ProcessRead, readProcessSync } from './process-descriptors.ts';
import {
  measureScratchCleanup,
  type ScratchCleanupObserver,
} from './run-scratch-cleanup-timing.ts';
import {
  type LsofResult,
  lsofSync,
  processesFromLsof,
  processesFromLsofSync,
  runLsof,
} from './run-scratch-lsof.ts';

/**
 * What a run started inside its own directory and did not take with it.
 *
 * Giving back the directory is half of giving back the run. A gate run starts a
 * process supervisor inside its scratch; the directory was swept on every
 * observable exit, and the supervisor was swept by nothing — measured on a
 * shared node, six daemons still running seven days later with their scratch
 * long gone, holding memory on the machine where the next release then died for
 * want of it. The mechanism that names an owner and sweeps by its liveness had
 * no opinion about processes at all.
 *
 * A process is this run's if the kernel says so: its working directory, its
 * executable or its environment points inside the directory about to be
 * removed. Arguments are not consulted — a relative path in someone's command
 * line resolves in their directory, not in this one.
 *
 * The source is per platform, and a platform whose processes cannot be read says
 * so. Linux reads `/proc`; macOS has no `/proc` at all, and the previous version
 * read it anyway and therefore always answered "no processes" there — the
 * comment said the source was Linux-only, but the consequence was not named, so
 * the protection against removing a directory from under live processes was
 * absent on that platform rather than degraded. An empty list and "cannot tell"
 * are different answers and are now different values: `known: false` carries the
 * reason instead of a silence that reads as evidence.
 */
export type RootedProcesses =
  | {
      known: true;
      pids: number[];
      /** Processes whose holdings could not be read: the list above says nothing about them. */
      unchecked: string[];
    }
  | { known: false; reason: string };

/**
 * What `/proc` says about which processes live inside `root`.
 *
 * Three outcomes per process, none of them an empty answer by accident. A process that left
 * between the listing and the read (`ENOENT`, `ESRCH`) is gone and is not inside. A process
 * the kernel refuses to show this caller (`EACCES`) belongs to another user when its `/proc`
 * entry is owned by someone else, and that process is not this run's to stop; when the entry
 * is the caller's own, the refusal means the caller cannot tell, and so does an unreadable
 * `/proc` or any other failure. "Cannot tell" about the whole table is `known: false` with
 * its reason; about one process it is an `unchecked` entry beside the processes that were
 * identified, so one process that will not answer does not stop the others being stopped.
 * The removal that follows says what it went ahead without checking instead of reporting an
 * empty directory.
 *
 * Synchronous on purpose, and the only reader of the table: a signal or exit handler may not
 * await, and has to ask exactly this question before it removes the directory. A second,
 * asynchronous copy would answer the same question with its own drift. The table is memory the
 * kernel formats on read, so the walk costs milliseconds even on a busy machine.
 */
function processesFromProc(
  root: string,
  own: Set<number>,
  procRoot: string,
  programOnly: boolean,
): RootedProcesses {
  const listing = presenceOfSync(() => readdirSync(procRoot));
  if (listing.status !== 'ok')
    return {
      known: false,
      reason:
        listing.status === 'absent'
          ? `${procRoot} does not exist, so which processes live inside the directory cannot be read`
          : `${procRoot} cannot be listed (${describeFailure(listing.cause)})`,
    };
  const uid = process.getuid?.();
  /*
   * The earliest a process this run left inside the directory can have started: when the directory
   * came to exist, or, when it is already gone or its filesystem records no birth, when this
   * process started — a run cannot leave behind a process older than itself.
   */
  const born = presenceOfSync(() => statSync(root));
  const rootBirth =
    born.status === 'ok' && born.value.birthtimeMs > 0
      ? born.value.birthtimeMs
      : performance.timeOrigin;
  const found: number[] = [];
  const unchecked: string[] = [];
  for (const entry of listing.value) {
    const pid = Number(entry);
    if (!Number.isInteger(pid) || pid <= 0 || own.has(pid)) continue;
    let reads: ProcessRead<string>[];
    try {
      const program = readProcessSync(() => readlinkSync(`${procRoot}/${pid}/exe`));
      reads = programOnly
        ? [program]
        : [
            readProcessSync(() => readlinkSync(`${procRoot}/${pid}/cwd`)),
            program,
            readProcessSync(() => readFileSync(`${procRoot}/${pid}/environ`, 'utf8')),
          ];
    } catch (cause) {
      unchecked.push(`process ${pid} could not be read (${describeFailure(cause)})`);
      continue;
    }
    if (reads.some((read) => read.state === 'gone')) continue;
    const refused = reads.find((read) => read.state === 'refused');
    if (refused) {
      const entryOwner = presenceOfSync(() => statSync(`${procRoot}/${pid}`));
      if (entryOwner.status === 'absent') continue;
      if (entryOwner.status === 'ok' && uid !== undefined && entryOwner.value.uid !== uid)
        continue;
      /*
       * A process of this account that will not show its descriptors (a user service manager
       * is not dumpable) and started before the directory existed, or before this run, was not
       * started inside it by this run, and a run stops only what it left behind.
       */
      if (entryOwner.status === 'ok' && entryOwner.value.mtimeMs < rootBirth) continue;
      unchecked.push(`process ${pid} refused to show what it holds (${refused.code})`);
      continue;
    }
    const names = programOnly ? `${root}${path.sep}` : root;
    if (reads.some((read) => read.state === 'read' && read.value.includes(names)))
      found.push(pid);
  }
  return { known: true, pids: found, unchecked };
}

function describeFailure(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export async function processesRootedIn(
  root: string,
  options: {
    platform?: NodeJS.Platform;
    run?: (command: string, args: string[], signal?: AbortSignal) => Promise<LsofResult>;
    lsof?: string | null;
    /** Where the kernel's process table is mounted; a test points it at a fixture tree. */
    procRoot?: string;
    /**
     * Only the processes whose program lies in the directory. One that merely names it in its
     * environment, as everything a program of that directory started does, is not counted.
     */
    programOnly?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<RootedProcesses> {
  options.signal?.throwIfAborted();
  const own = new Set<number>([process.pid, process.ppid]);
  const platform = options.platform ?? process.platform;
  if (platform === 'linux')
    return processesFromProc(
      root,
      own,
      options.procRoot ?? '/proc',
      options.programOnly ?? false,
    );
  const run = options.run ?? runLsof;
  const lsof = options.lsof === undefined ? (Bun.which('lsof') ?? null) : options.lsof;
  return processesFromLsof(root, own, run, lsof, options.signal);
}

/**
 * Send one signal. A process that is already gone (`ESRCH`) is the outcome the signal asked
 * for, so it is not a failure; a process that refuses the signal (`EPERM`) is still running
 * inside a directory about to be removed, and the line that names it is the only evidence.
 */
function signalRefusal(
  kill: typeof process.kill,
  pid: number,
  signal: 'SIGTERM' | 'SIGKILL',
): string | null {
  try {
    kill(pid, signal);
    return null;
  } catch (error) {
    if (errnoCodeOf(error) === 'ESRCH') return null;
    return `process ${pid} refused ${signal}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** What could not be checked and what could not be signalled, as the one line a caller prints; `null` when nothing is left unsaid. */
function leftUnsaid(
  unchecked: readonly string[],
  refused: readonly string[],
): string | null {
  const parts = [
    ...(unchecked.length === 0
      ? []
      : [
          `${unchecked.length} process(es) could not be inspected: ${unchecked.join('; ')}`,
        ]),
    ...(refused.length === 0
      ? []
      : [`${refused.length} process(es) could not be stopped: ${refused.join('; ')}`]),
  ];
  return parts.length === 0 ? null : parts.join('; ');
}

/**
 * Ask them to go, then insist.
 *
 * A supervisor asked politely writes its state and exits; one that ignores the
 * request is not owed a second chance by a directory that is about to stop
 * existing under it. A process that exited between the two lines is the outcome being asked
 * for; one that refuses the signal is reported in `unknown` and is not counted as stopped.
 */
export async function terminateRootedIn(
  root: string,
  kill = process.kill,
  observe?: ScratchCleanupObserver,
  lookupOptions?: Parameters<typeof processesRootedIn>[1],
): Promise<{ stopped: number; unknown: string | null; refused: number }> {
  const answer = await measureScratchCleanup(
    'process-lookup',
    observe,
    () => processesRootedIn(root, lookupOptions),
    (value) =>
      !value.known
        ? { status: 'unknown', detail: value.reason }
        : {
            status: value.unchecked.length ? 'unknown' : 'succeeded',
            detail: value.unchecked.length ? value.unchecked.join('; ') : null,
          },
  );
  return measureScratchCleanup(
    'process-termination',
    observe,
    async () => {
      if (!answer.known) return { stopped: 0, unknown: answer.reason, refused: 0 };
      const rooted = answer.pids;
      if (rooted.length === 0)
        return { stopped: 0, unknown: leftUnsaid(answer.unchecked, []), refused: 0 };
      const refused = new Map<number, string>();
      for (const pid of rooted) {
        const refusal = signalRefusal(kill, pid, 'SIGTERM');
        if (refusal) refused.set(pid, refusal);
      }
      await sleepAbortable(200, lookupOptions?.signal);
      for (const pid of rooted) {
        if (!isProcessRunning(pid)) {
          refused.delete(pid);
          continue;
        }
        const refusal = signalRefusal(kill, pid, 'SIGKILL');
        if (refusal) refused.set(pid, refusal);
        else refused.delete(pid);
      }
      return {
        stopped: rooted.length - refused.size,
        unknown: leftUnsaid(answer.unchecked, [...refused.values()]),
        refused: refused.size,
      };
    },
    (value) => ({
      status:
        value.refused > 0 ? 'refused' : value.unknown === null ? 'succeeded' : 'unknown',
      detail: value.unknown,
    }),
  );
}

/**
 * `killRootedInSync` for a caller that can wait: the same answer and the same SIGKILL, with the
 * lookup asked without blocking — on a Mac that is `lsof` listing every process's working
 * directory and executable, which a sweep of several dead roots would otherwise hold the event
 * loop for.
 */
export async function killRootedIn(
  root: string,
  kill: typeof process.kill = process.kill,
  signal?: AbortSignal,
): Promise<{ killed: number[]; unknown: string | null }> {
  const answer = await processesRootedIn(root, signal ? { signal } : {});
  return answer.known ? killEach(answer, kill) : { killed: [], unknown: answer.reason };
}

/** SIGKILL each process found, and what could not be said of the lookup or the kills. */
function killEach(
  answer: Extract<RootedProcesses, { known: true }>,
  kill: typeof process.kill,
): { killed: number[]; unknown: string | null } {
  const killed: number[] = [];
  const refused: string[] = [];
  for (const pid of answer.pids) {
    const refusal = signalRefusal(kill, pid, 'SIGKILL');
    if (refusal) refused.push(refusal);
    else killed.push(pid);
  }
  return { killed, unknown: leftUnsaid(answer.unchecked, refused) };
}

/**
 * What a run that is being killed does about what it started: stop it, at once.
 *
 * The exit and signal handlers may only do synchronous work, so there is no asking politely
 * and no waiting for an answer — and the directory goes in the same breath, so a supervisor
 * left alive would be running over a path that no longer exists. A gate that exits through
 * `process.exit` or dies of a signal without this removes its scratch and leaves the process
 * supervisor it started inside it, reparented to init: measured, a supervisor alive more than
 * three hours after the gate that started it, holding that gate's whole run scope open.
 *
 * Linux is answered from `/proc`. macOS has none, and its replacement (`lsof`) is run
 * synchronously here: Bun can wait for a child in the same breath. A lookup that cannot run is
 * reported, not skipped silently.
 */
export function killRootedInSync(
  root: string,
  options: {
    platform?: NodeJS.Platform;
    procRoot?: string;
    kill?: typeof process.kill;
    runSync?: (command: string, args: string[]) => LsofResult;
    lsof?: string | null;
  } = {},
): { killed: number[]; unknown: string | null } {
  const own = new Set<number>([process.pid, process.ppid]);
  const answer =
    (options.platform ?? process.platform) === 'linux'
      ? processesFromProc(root, own, options.procRoot ?? '/proc', false)
      : processesFromLsofSync(
          root,
          own,
          options.runSync ?? lsofSync,
          options.lsof === undefined ? (Bun.which('lsof') ?? null) : options.lsof,
        );
  return answer.known
    ? killEach(answer, options.kill ?? process.kill)
    : { killed: [], unknown: answer.reason };
}
