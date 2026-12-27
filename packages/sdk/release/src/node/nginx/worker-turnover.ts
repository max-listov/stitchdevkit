import { readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { sleepAbortable } from '../../../../src/abortable-sleep.ts';

/** nginx starts new workers, waits a tenth of a second and dismisses the old ones. */
const TURNOVER_DEADLINE_MS = 10_000;
const TURNOVER_POLL_MS = 25;
/** The title of a worker that takes connections; one that was dismissed adds `is shutting down`. */
const ACCEPTING = 'nginx: worker process';

/** What the system says of a process, and nothing of one that has ended. */
async function factOf(procRoot: string, pid: string, fact: string): Promise<string> {
  try {
    return await readFile(path.join(procRoot, pid, fact), 'utf8');
  } catch {
    // tolerates: a process that ended between the listing and the reading serves nobody.
    return '';
  }
}

async function isAccepting(procRoot: string, pid: string): Promise<boolean> {
  const title = await factOf(procRoot, pid, 'cmdline');
  return title.replaceAll('\0', ' ').trim() === ACCEPTING;
}

/** The file a process runs; a package that was updated since leaves its old file marked as deleted. */
async function programOf(procRoot: string, pid: string): Promise<string | null> {
  try {
    const file = await readlink(path.join(procRoot, pid, 'exe'));
    return file.replace(/ \(deleted\)$/, '');
  } catch {
    // tolerates: a process that ended, or one of another account, is not the nginx this one signals.
    return null;
  }
}

/** The workers of this program that take connections now, by the master that started them. */
async function acceptingWorkers(procRoot: string, program: string): Promise<string[][]> {
  let entries: string[];
  try {
    entries = await readdir(procRoot);
  } catch {
    // tolerates: a system without /proc names no worker, and the signal is all that is known there.
    return [];
  }
  const byMaster = new Map<string, string[]>();
  for (const pid of entries) {
    if (!/^\d+$/.test(pid) || !(await isAccepting(procRoot, pid))) continue;
    if ((await programOf(procRoot, pid)) !== program) continue;
    const status = await factOf(procRoot, pid, 'status');
    const master = /^PPid:\s*(\d+)$/m.exec(status)?.[1];
    if (master) byMaster.set(master, [...(byMaster.get(master) ?? []), pid]);
  }
  return [...byMaster.values()];
}

/**
 * Signal nginx to read its configuration again and return once the new one serves.
 *
 * The signal is answered at once and the old workers take connections a moment longer, with the old
 * servers and certificates: whoever asks right after it may be told of a site that is another's. A
 * machine can hold more than one nginx, and only the one that was signalled replaces its workers. One
 * that is signalled through a wrapper runs a file of another name: there the signal is the whole answer.
 */
export async function awaitWorkerTurnover(
  signal: () => Promise<void>,
  options: {
    /** The file nginx runs, links followed; null when the system has none. */
    readonly program: string | null;
    readonly procRoot?: string;
    readonly deadlineMs?: number;
  },
): Promise<void> {
  const procRoot = options.procRoot ?? '/proc';
  const earlier =
    options.program === null ? [] : await acceptingWorkers(procRoot, options.program);
  await signal();
  if (earlier.length === 0) return;
  const deadline = performance.now() + (options.deadlineMs ?? TURNOVER_DEADLINE_MS);
  for (;;) {
    for (const workers of earlier) {
      const still = await Promise.all(workers.map((pid) => isAccepting(procRoot, pid)));
      if (!still.includes(true)) return;
    }
    if (performance.now() >= deadline)
      throw new Error(
        'nginx-reload-not-taken: nginx accepted the signal and its earlier workers still serve; its error log says what it refused',
      );
    await sleepAbortable(TURNOVER_POLL_MS);
  }
}
