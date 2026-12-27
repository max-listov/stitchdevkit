import { processesRootedIn } from '../../../src/run-scratch-processes.ts';

/** Whether anything still runs from a directory, asked of the machine's process table. */
export type GenerationInUse = (directory: string) => Promise<string | null>;

/**
 * Why a generation of the node may not be removed yet, or `null` when nothing runs from it.
 *
 * A run that waits in the queue was started by the generation of that moment, and its turn may come a
 * day and several installs later. Its process survives the removal of the file; on a node that puts
 * runs under limits it starts the same file once more inside its scope, and that start does not.
 * The answer is read from the open files and not from the command lines, which name a program by the
 * word it was typed as. A machine that cannot say who runs keeps the directory: it costs disk space,
 * and removing it may cost somebody's run.
 */
export const generationInUse: GenerationInUse = async (directory) => {
  const found = await processesRootedIn(directory, { programOnly: true });
  if (!found.known) return `what runs from it is unknown: ${found.reason}`;
  if (found.pids.length > 0) return `process ${found.pids.join(', ')} runs from it`;
  return found.unchecked.length > 0 ? found.unchecked.join('; ') : null;
};
