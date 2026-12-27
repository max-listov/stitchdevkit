import { chmod, constants, copyFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { CommandStartError } from '../../../src/command-error.ts';
import { withRunScratch } from '../../../src/run-scratch.ts';

/** Whether a file is among the dependencies this update sets aside and installs again. */
function isReplacedByUpdate(consumerRoot: string, file: string): boolean {
  const relative = path.relative(consumerRoot, file);
  return !relative.startsWith('..') && relative.split(path.sep).includes('node_modules');
}

/**
 * Run an update with a Bun that stays where it is while the update replaces `node_modules`.
 *
 * A project may hold `bun` as a dependency, and `bun x` or a package script then puts its
 * `node_modules/.bin` first on `PATH`. The update sets `node_modules` aside before it installs, so that Bun
 * was gone by the first command it had to start. It is copied out for the time of the update and not
 * exchanged for another one on the machine: the version the project chose is the one that writes its
 * lockfile.
 */
export async function withUpdateRuntime<T>(
  input: { consumerRoot: string; bunExecutable?: string },
  update: (bunExecutable: string) => Promise<T>,
): Promise<T> {
  const chosen = input.bunExecutable ?? Bun.which('bun') ?? process.execPath;
  const file = await realpath(chosen);
  if (!isReplacedByUpdate(await realpath(input.consumerRoot), file))
    return await update(chosen);
  return await withRunScratch({ prefix: 'consumer-npm-runtime' }, async ({ root }) => {
    const copy = path.join(root, 'bun');
    await copyFile(file, copy, constants.COPYFILE_FICLONE);
    await chmod(copy, 0o755);
    return await update(copy);
  });
}

/** Name the step of the update at which a program could not be started; other failures name themselves. */
export async function atUpdateStep<T>(step: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (!(error instanceof CommandStartError)) throw error;
    throw new Error(`consumer-update-step-not-started: ${step}: ${error.message}`, {
      cause: error,
    });
  }
}
