import { readFile, stat } from 'node:fs/promises';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { processesUnder } from '../system/process-tree-memory.ts';
import {
  type FileOpeners,
  loadFileOpeners,
  type OpenFile,
} from './shared-file-openers.ts';

/** What the processes of a run do with one lock file now. */
export interface FileUse {
  readonly used: boolean;
  readonly waiting: boolean;
}

/** Looks at one file; each file is asked for again and again, in the order of time. */
export type FileUseLook = (file: string) => Promise<FileUse>;

const UNUSED: FileUse = { used: false, waiting: false };

/** The device of a file as `/proc/locks` writes it: major and minor number, in hexadecimal. */
function lockDevice(device: number): string {
  const major = Math.floor(device / 256) % 4_096;
  const minor = (device % 256) + Math.floor(device / 1_048_576) * 256;
  const hex = (value: number) => value.toString(16).padStart(2, '0');
  return `${hex(major)}:${hex(minor)}`;
}

/** Exclusive `flock` holders and waiters: `31: -> FLOCK ADVISORY WRITE <pid> <dev>:<inode> 0 EOF`. */
function linuxFileUse(
  owned: (pids: readonly number[]) => Promise<ReadonlySet<number>>,
): FileUseLook {
  return async (file) => {
    const [stats, locks] = await Promise.all([
      orNullWhenAbsent(() => stat(file)),
      readFile('/proc/locks', 'utf8'),
    ]);
    if (stats === null) return UNUSED;
    const id = `${lockDevice(stats.dev)}:${stats.ino}`;
    const holders: number[] = [];
    const blocked: number[] = [];
    for (const line of locks.split('\n')) {
      const found = /^\d+: (-> )?FLOCK +\S+ +WRITE +(\d+) (\S+) /u.exec(line);
      if (found?.[3] === id)
        (found[1] === undefined ? holders : blocked).push(Number(found[2]));
    }
    if (holders.length === 0) return UNUSED;
    const mine = await owned([...holders, ...blocked]);
    const holds = holders.some((pid) => mine.has(pid));
    const waiting = !holds && blocked.some((pid) => mine.has(pid));
    return { used: holds || waiting, waiting };
  };
}

/** How often everybody on the machine is asked, which takes a hundred times as long as the run alone. */
const EVERYONE_MS = 10_000;

/**
 * macOS says who has the file open and not who holds its lock. So the run waits while a process that
 * had the file open before the run did still has it. Everybody is asked once in ten seconds: one that
 * came in the last seconds before the run is not known to be first, and its wait is not counted.
 */
export function darwinFileUse(
  openers: FileOpeners,
  options: {
    root: number;
    now: () => number;
    identify: (file: string) => Promise<OpenFile | null>;
  },
): FileUseLook {
  const files = new Map<
    string,
    { others: readonly number[]; askedAt: number; ahead: readonly number[] | null }
  >();
  return async (file) => {
    const id = await options.identify(file);
    if (id === null) {
      files.delete(file);
      return UNUSED;
    }
    const own = openers.below(options.root);
    const used = openers.among(own, id).length > 0;
    const last = files.get(file) ?? { others: [], askedAt: -Infinity, ahead: null };
    files.set(file, last);
    if (used) {
      last.ahead = openers.among(last.ahead ?? last.others, id);
      return { used, waiting: last.ahead.length > 0 };
    }
    last.ahead = null;
    if (options.now() - last.askedAt >= EVERYONE_MS) {
      const mine = new Set([...own, options.root]);
      last.others = openers.among(
        openers.everyone().filter((pid) => !mine.has(pid)),
        id,
      );
      last.askedAt = options.now();
    }
    return UNUSED;
  };
}

/** How this system is asked about the processes `root` started; `null` when it cannot be. */
export async function systemFileUse(root: number): Promise<FileUseLook | null> {
  if (process.platform === 'linux')
    return linuxFileUse((pids) => processesUnder(root, pids));
  const openers = await loadFileOpeners();
  return (
    openers &&
    darwinFileUse(openers, {
      root,
      now: () => performance.now(),
      identify: (file) =>
        orNullWhenAbsent(async () => {
          const { dev, ino } = await stat(file, { bigint: true });
          return { device: Number(BigInt.asUintN(32, dev)), inode: ino };
        }),
    })
  );
}
