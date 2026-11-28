import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

/** Flushes a directory's own entries to disk: a rename or an append is durable only once its directory is. */
export async function syncDirectory(directory: string): Promise<void> {
  const handle = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}
