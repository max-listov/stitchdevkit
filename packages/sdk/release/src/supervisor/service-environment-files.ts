import { readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import {
  SERVICE_ENVIRONMENT_SUFFIX,
  type ServiceEnvironmentFile,
} from './service-environment-file.ts';

/* Apart from the file's form: the entry a stand declaration imports renders units and writes nothing. */

/** Puts the file where its unit loads it from. Only root reads it: systemd does, before it drops to the account of the unit. */
export async function writeServiceEnvironmentFile(
  file: ServiceEnvironmentFile | null,
): Promise<void> {
  if (file === null) return;
  await mkdirExactMode(path.dirname(file.path), { mode: 0o755, recursive: true });
  await writeFileAtomic(file.path, file.contents, { mode: 0o600 });
}

/** Removes the files earlier values left in `place`, once systemd has read the unit that names `kept`. */
export async function removeEarlierServiceEnvironmentFiles(
  place: string,
  kept: ServiceEnvironmentFile | null,
): Promise<void> {
  // tolerates: a unit that never had values of its own has no folder.
  const names = await readdir(place).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  for (const name of names)
    if (
      name.endsWith(SERVICE_ENVIRONMENT_SUFFIX) &&
      (kept === null || name !== path.basename(kept.path))
    )
      await rm(path.join(place, name), { force: true });
}
