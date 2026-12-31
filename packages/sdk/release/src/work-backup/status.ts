import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { type WorkBackupStatus, WorkBackupStatusSchema } from './contract.ts';

const statusFile = (stateFolder: string): string =>
  path.join(stateFolder, 'work-backup.json');

/** What the last try came to; `null` before the first one. A file nobody can read is an error and not "no copy yet". */
export async function readStatus(stateFolder: string): Promise<WorkBackupStatus | null> {
  const text = await orNullWhenAbsent(() => readFile(statusFile(stateFolder), 'utf8'));
  return text === null ? null : WorkBackupStatusSchema.parse(JSON.parse(text));
}

export async function writeStatus(
  stateFolder: string,
  status: WorkBackupStatus,
): Promise<void> {
  await writeFileAtomic(statusFile(stateFolder), `${JSON.stringify(status)}\n`, {
    mode: 0o600,
  });
}
