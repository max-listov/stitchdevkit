import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * A hold on a name among processes that share a directory: one `mkdir` takes it, a `pid` file
 * inside names the holder, and a hold whose holder is gone is cleared by whoever finds it.
 *
 * The directory is the whole protocol, so it works across the workers of one test run and the
 * processes they start, with no daemon to outlive them: the run's scratch removes every hold.
 */

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    /* tolerates: ESRCH, a holder that is gone; EPERM still means the process exists. */
    return error instanceof Error && 'code' in error && error.code === 'EPERM';
  }
}

/** The pid recorded in a hold, or null when there is no hold or it names nobody yet. */
export async function holderOf(hold: string): Promise<number | null> {
  // tolerates: a hold that was released or not yet written; either way nobody is named.
  const text = await readFile(path.join(hold, 'pid'), 'utf8').catch(() => null);
  const pid = text === null ? Number.NaN : Number(text);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/** Take the hold if nobody has it; the caller releases it with `releaseHold`. */
export async function takeHold(hold: string): Promise<boolean> {
  const taken = await mkdir(hold).then(
    () => true,
    (error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'EEXIST')
        return false;
      throw error;
    },
  );
  if (taken) await writeFile(path.join(hold, 'pid'), String(process.pid));
  return taken;
}

export async function releaseHold(hold: string): Promise<void> {
  await rm(hold, { recursive: true, force: true });
}

/**
 * Clear a hold whose holder has died, and say whether it did. A hold that names nobody yet is
 * being written, not abandoned, and is left alone.
 */
export async function clearDeadHold(hold: string): Promise<boolean> {
  const holder = await holderOf(hold);
  if (holder === null || processAlive(holder)) return false;
  await releaseHold(hold);
  return true;
}
