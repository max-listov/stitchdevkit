import { rotateLaunchdLogFile } from '../../supervisor/launchd-log-rotation.ts';

/** Past this size the log of the scheduled update job is cut before the next run writes to it. */
export const NODE_UPDATE_LOG_MAX_BYTES = 1_048_576;

/** How much of the end of the log a cut keeps, less the line the cut falls in. */
export const NODE_UPDATE_LOG_KEPT_BYTES = 262_144;

/**
 * Keeps the log of the scheduled update job within a bound.
 *
 * Delegates to the shared in-place `launchd` log rotator (`maxBackups: 0`) so the inode held by
 * `launchd`'s append descriptor stays intact while only the trailing whole lines are retained.
 */
export async function boundNodeUpdateLog(
  file: string,
  limits: { maxBytes: number; keptBytes: number } = {
    maxBytes: NODE_UPDATE_LOG_MAX_BYTES,
    keptBytes: NODE_UPDATE_LOG_KEPT_BYTES,
  },
): Promise<'absent' | 'within' | 'cut'> {
  const outcome = await rotateLaunchdLogFile(file, { ...limits, maxBackups: 0 });
  if (outcome.status === 'absent' || outcome.status === 'within') return outcome.status;
  if (outcome.status === 'rotated') return 'cut';
  if (outcome.status === 'busy') return 'within';
  if (outcome.status === 'skipped') {
    throw new Error(`node-update log cannot be rotated (${outcome.reason}): ${file}`);
  }
  throw outcome.cause ?? new Error(outcome.detail);
}
