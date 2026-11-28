import { open } from 'node:fs/promises';
import { isMissing } from '../../../../src/fs-presence.ts';

/** Past this size the log of the scheduled update job is cut before the next run writes to it. */
export const NODE_UPDATE_LOG_MAX_BYTES = 1_048_576;

/** How much of the end of the log a cut keeps, less the line the cut falls in. */
export const NODE_UPDATE_LOG_KEPT_BYTES = 262_144;

/**
 * Keeps the log of the scheduled update job within a bound.
 *
 * launchd appends everything the job prints to one file and never removes any of it: four runs an
 * hour add one result line each, for as long as the node lives. The file cannot be replaced by a
 * new one, because launchd opens it before the job starts and the job writes through that
 * descriptor; a rename would leave the run writing into a file nothing names. So the cut is made
 * in the file itself: its last lines are moved to its start and the rest is dropped. The
 * descriptor appends, and what the run prints lands after the lines that were kept.
 */
export async function boundNodeUpdateLog(
  file: string,
  limits: { maxBytes: number; keptBytes: number } = {
    maxBytes: NODE_UPDATE_LOG_MAX_BYTES,
    keptBytes: NODE_UPDATE_LOG_KEPT_BYTES,
  },
): Promise<'absent' | 'within' | 'cut'> {
  const handle = await open(file, 'r+').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (handle === null) return 'absent';
  try {
    const { size } = await handle.stat();
    if (size <= limits.maxBytes) return 'within';
    const end = Buffer.alloc(Math.min(limits.keptBytes, size));
    await handle.read(end, 0, end.length, size - end.length);
    /* Whole lines only: the line the cut falls in is dropped with what is before it. */
    const kept = end.subarray(end.indexOf(0x0a) + 1);
    await handle.write(kept, 0, kept.length, 0);
    await handle.truncate(kept.length);
    return 'cut';
  } finally {
    await handle.close();
  }
}
