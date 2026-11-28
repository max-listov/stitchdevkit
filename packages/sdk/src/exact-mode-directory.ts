import { chmod, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from './fs-presence.ts';

/**
 * Create a directory that exists only with the mode that was asked for, or narrower, and give what
 * was created exactly that mode.
 *
 * `mkdir`'s `mode` is masked by the process umask exactly as `writeFile`'s is, so
 * a call declaring `0o750` produces `0o700` wherever the umask is `077`. Measured
 * in these packages: 88 such calls, 60 of them `0o750` and 26 `0o755` — every one
 * of them wrong under a strict umask, and invisible to whoever wrote it because
 * the difference only shows to a reader running as a different user.
 *
 * What makes this different from the file case, and the reason it is a separate
 * function rather than another `chmod` after the call: a directory that already
 * exists must not be touched. `mkdir` with `recursive: true` says nothing about
 * the mode of a directory it found, and an unconditional `chmod` would overwrite
 * permissions the node's operator set by hand — that is not restoring a declared
 * mode, it is discarding somebody's decision.
 *
 * The two cases are told apart by `mkdir` itself rather than by looking first: each level is
 * created on its own, and `EEXIST` is the kernel's answer that this call did not make it. A check
 * before the call would be a race — between the check and the create, another process finishes
 * the job.
 *
 * `recursive` is named at every call and has no default, because the two meanings are opposite
 * and one of them is a guarantee. A non-recursive `mkdir` refuses a directory that exists, and
 * four call sites here used exactly that as their admission check — one of them to refuse a
 * second launch under the same invocation id. A sweep that supplied `true` for everybody removed
 * that refusal silently, and the only thing that said so was a test named after it.
 *
 * Answers the topmost directory this call created, or `undefined` when it created none; a
 * non-recursive call either created the directory or threw.
 */
export async function mkdirExactMode(
  directory: string,
  options: { mode: number; recursive: boolean },
): Promise<string | undefined> {
  if (!options.recursive) {
    await createLevel(directory, options.mode, 'refuse');
    return directory;
  }
  return createChain(path.resolve(directory), options.mode);
}

/**
 * Creates the missing levels of `directory` from the top down, each one given its exact mode
 * before the next is made inside it.
 *
 * One recursive `mkdir` with the mode would create every level masked by the umask before any of
 * them could be given its mode, and a umask that takes the owner's search bit (`0o777`, `0o100`)
 * leaves a parent nobody but root may create a child in: the call failed `EACCES` on the second
 * level for every account but root. Level by level, each directory has its exact mode by the time
 * the next one is created inside it, and none of them ever exists wider than the mode.
 */
async function createChain(directory: string, mode: number): Promise<string | undefined> {
  const level = await createLevel(directory, mode, 'report');
  if (level === 'created') return directory;
  if (level === 'found') return undefined;
  const parent = path.dirname(directory);
  const first = await createChain(parent, mode);
  /* The parent exists now; a missing one a second time is a real error, not a level to make. */
  const again = await createLevel(directory, mode, 'report-found');
  return first ?? (again === 'created' ? directory : undefined);
}

/**
 * Creates one directory no wider than `mode` and gives it exactly `mode`. A directory already
 * there is reported as found and left alone, unless the caller refuses it; anything else at the
 * path, and a missing parent the caller does not handle, is the error `mkdir` raised.
 */
async function createLevel(
  directory: string,
  mode: number,
  existing: 'refuse' | 'report' | 'report-found',
): Promise<'created' | 'found' | 'missing-parent'> {
  try {
    // biome-ignore lint/plugin: this is the helper the rule names; the umask can only narrow the mode given at creation, and the exact mode follows.
    await mkdir(directory, { mode });
  } catch (error) {
    if (isMissing(error) && existing === 'report') return 'missing-parent';
    if (
      error instanceof Error &&
      'code' in error &&
      error.code === 'EEXIST' &&
      existing !== 'refuse' &&
      (await stat(directory)).isDirectory()
    )
      return 'found';
    throw error;
  }
  await chmod(directory, mode);
  return 'created';
}
