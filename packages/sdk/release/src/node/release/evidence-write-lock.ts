import path from 'node:path';
import { withKernelFileLock } from '../../system/kernel-file-lock.ts';

/**
 * Record publication serializes on one runtime-state lock. The path is the one every engine since
 * 0.235.0 takes, so engines of different versions writing one root still take the same lock.
 */
export function withEvidenceWriteLock<T>(
  runtimeStateRoot: string,
  action: () => Promise<T>,
): Promise<T> {
  return withKernelFileLock(
    path.join(runtimeStateRoot, 'archive/.evidence-epoch.lock'),
    action,
  );
}

/** Receipt, rehearsal and attempt directories belong directly to the runtime state root. */
export function withEvidenceRecordWrite<T>(
  recordFile: string,
  action: () => Promise<T>,
): Promise<T> {
  return withEvidenceWriteLock(path.dirname(path.dirname(recordFile)), action);
}
