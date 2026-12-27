import { randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isProcessRunning } from 'stitchkit/process';
import { isMissing } from './fs-presence.ts';
import { errnoCodeOf } from './os-errno.ts';

/**
 * A hold on a name among processes that share a directory: one `mkdir` takes it, a `pid` file
 * inside names the holder, and a hold whose holder is gone is cleared by whoever finds it.
 *
 * The directory is the whole protocol, so it works across the workers of one test run and the
 * processes they start, with no daemon to outlive them: the run's scratch removes every hold.
 */

/** The pid recorded in a hold, or null when there is no hold or it names nobody. */
export async function holderOf(hold: string): Promise<number | null> {
  // tolerates: a hold that was released or not yet written; either way nobody is named.
  const text = await readFile(path.join(hold, 'pid'), 'utf8').catch(() => null);
  const pid = text === null ? Number.NaN : Number(text);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

/**
 * Take the hold if nobody has it; the caller releases it with `releaseHold`. The hold appears
 * with its pid already in it (written beside it, then renamed into place), so nobody ever finds a
 * hold that names no holder.
 */
export async function takeHold(hold: string): Promise<boolean> {
  const taking = `${hold}.taking-${process.pid}-${randomUUID()}`;
  await mkdir(taking);
  await writeFile(path.join(taking, 'pid'), String(process.pid));
  return publishByRename(taking, hold);
}

/**
 * Release a hold this process took. It is moved aside by one rename and removed there: a removal in
 * place leaves an empty directory for a moment, and another process's hold renamed over it would
 * then be removed with it.
 */
export async function releaseHold(hold: string): Promise<void> {
  const released = `${hold}.released-${process.pid}-${randomUUID()}`;
  try {
    await rename(hold, released);
  } catch (error) {
    /* tolerates: a hold that is already gone. */
    if (isMissing(error)) return;
    throw error;
  }
  await rm(released, { recursive: true, force: true });
}

/**
 * Clear a hold whose holder has died, and say whether the name is free of it.
 *
 * The pid is read before the hold is removed, and between the two another process may clear the
 * same dead hold and take the name: a plain removal then removed a live hold and let a second
 * holder in. So the hold is moved aside first, by a rename only one process wins, and removed only
 * if what was moved still names the dead holder; a live hold moved by mistake is put back. What is
 * left is a put-back that loses to a third process taking the free name in between: two holders
 * then build the same name, and `publishByRename` lets the second publication yield to the first.
 */
export async function clearDeadHold(hold: string): Promise<boolean> {
  const holder = await holderOf(hold);
  if (holder === null || isProcessRunning(holder)) return false;
  const aside = `${hold}.cleared-${process.pid}-${randomUUID()}`;
  try {
    await rename(hold, aside);
  } catch (error) {
    /* tolerates: a hold another process already cleared or its holder released. */
    if (isMissing(error)) return true;
    throw error;
  }
  if ((await holderOf(aside)) === holder) {
    await rm(aside, { recursive: true, force: true });
    return true;
  }
  await publishByRename(aside, hold);
  return false;
}

/**
 * Publish a directory or regular file built beside `target` so the first caller wins and a reader
 * sees all of it or none.
 *
 * Directories are published with `rename`, which refuses to replace an existing non-empty
 * directory (`EEXIST`/`ENOTEMPTY`). Regular files are published with a POSIX hard `link` followed
 * by removing `built`, because `rename` silently overwrites an existing file whereas `link` fails
 * atomically with `EEXIST` when `target` already exists.
 *
 * When another process published `target` first, what it published stands, `built` is removed, and
 * `false` is returned. Any other filesystem error is raised.
 */
export async function publishByRename(built: string, target: string): Promise<boolean> {
  const info = await lstat(built);
  if (info.isDirectory()) {
    try {
      await rename(built, target);
      return true;
    } catch (error) {
      const code = errnoCodeOf(error);
      /* tolerates: another process already published a directory at target. */
      if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
      await rm(built, { recursive: true, force: true });
      return false;
    }
  }
  try {
    await link(built, target);
  } catch (error) {
    /* tolerates: another process already published a file at target. */
    if (errnoCodeOf(error) !== 'EEXIST') throw error;
    await rm(built, { force: true });
    return false;
  }
  await rm(built, { force: true });
  return true;
}

/** How often a process waiting for another one's build looks again. */
const HOLD_POLL_MS = 100;

/**
 * Build what one name stands for once among every process of a run that asks for it at the same
 * moment, and let the others use what it published.
 *
 * `reuse` takes what is already published and says whether there was anything; `build` makes it
 * and publishes it in one step a reader sees whole or not at all. The first process to miss takes
 * the hold, looks once more (another may have published while it waited) and builds; the others
 * wait and reuse. A hold whose process is gone is cleared and the build taken over, a build that
 * fails leaves the name free for the next caller, and a hold older than `holdLimitMs` stops the wait
 * with the caller's refusal naming its holder rather than a second build.
 */
export async function buildOnceUnderHold(input: {
  hold: string;
  reuse: () => Promise<boolean>;
  build: () => Promise<void>;
  holdLimitMs: number;
  /**
   * How long, in ms, the work the holder waits on has stood still (`watchCompilerPlaces`), or
   * `null` when nothing says: the limit counts that instead of the wait, so a holder queued behind
   * a run's moving compilers is waited for.
   */
  stillForMs?: () => Promise<number | null>;
  expired: (holder: number | null) => Error;
}): Promise<void> {
  await mkdir(path.dirname(input.hold), { recursive: true });
  const started = Date.now();
  for (;;) {
    if (await input.reuse()) return;
    if (await takeHold(input.hold)) {
      try {
        if (!(await input.reuse())) await input.build();
      } finally {
        await releaseHold(input.hold);
      }
      return;
    }
    if (await clearDeadHold(input.hold)) continue;
    const still = (await input.stillForMs?.()) ?? null;
    if ((still ?? Date.now() - started) > input.holdLimitMs)
      throw input.expired(await holderOf(input.hold));
    await Bun.sleep(HOLD_POLL_MS);
  }
}
