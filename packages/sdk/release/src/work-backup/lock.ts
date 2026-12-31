import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import {
  KernelFileLockTimeoutError,
  withKernelFileLock,
} from '../system/kernel-file-lock.ts';
import { WorkBackupRefusal } from './refusal.ts';

/** Do what changes the store of this machine; one at a time, because each writes the whole index. */
export async function withBackupLock<T>(
  stateFolder: string,
  action: () => Promise<T>,
): Promise<T> {
  await mkdir(stateFolder, { recursive: true, mode: 0o700 });
  try {
    return await withKernelFileLock(
      path.join(stateFolder, 'work-backup.lock'),
      action,
      undefined,
      1_000,
    );
  } catch (error) {
    if (!(error instanceof KernelFileLockTimeoutError)) throw error;
    throw new WorkBackupRefusal(
      'work-backup-running',
      'another copy of this machine is being taken or removed',
      { cause: error },
    );
  }
}
