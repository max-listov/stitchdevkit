import { chmod, stat } from 'node:fs/promises';
import path from 'node:path';
import { machineFolders } from '../../../src/devkit-folders.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { statOrNull } from '../../../src/fs-presence.ts';

/** The owner's, listed by its group and entered, not listed, by everybody else. */
const STATE_ROOT_MODE = 0o751;
const ENTERED_BY_ALL = 0o001;

/** The state root and, above it, the folder DevKit keeps it in when it is DevKit's. */
function passedFolders(stateRoot: string): string[] {
  const above = path.dirname(path.resolve(stateRoot));
  const own = path.basename(above) === path.basename(machineFolders().data);
  return [...(own ? [above] : []), stateRoot];
}

/** Whether a service of any account gets to what lies below the state root. */
export async function servicesEnterStateRoot(stateRoot: string): Promise<boolean> {
  for (const directory of passedFolders(stateRoot)) {
    const present = await statOrNull(directory);
    if (present === null || (present.mode & ENTERED_BY_ALL) === 0) return false;
  }
  return true;
}

/**
 * Lets the account of a service pass through the state root of the node to the program it runs
 * from there: a runtime of the store, the link that names a process.
 *
 * Whoever writes first on a new machine makes the root and the folder DevKit keeps it in, and most
 * writers make their folders for their owner alone, so every unit with an account of its own ended
 * with `203/EXEC`. Entering is all that is added: listing and reading stay what they were, and a
 * folder above that is not DevKit's is left alone.
 */
export async function letServicesEnterStateRoot(stateRoot: string): Promise<void> {
  for (const directory of passedFolders(stateRoot)) {
    await mkdirExactMode(directory, { mode: STATE_ROOT_MODE, recursive: true });
    const { mode } = await stat(directory);
    if ((mode & ENTERED_BY_ALL) === 0)
      await chmod(directory, (mode & 0o7777) | ENTERED_BY_ALL);
  }
}
