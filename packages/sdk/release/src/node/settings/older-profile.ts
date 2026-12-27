import { lstat, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { orNullWhenAbsent, statOrNull } from '../../../../src/fs-presence.ts';
import { atomicSymlink } from '../../host-apps/install/installed-files.ts';
import { NODE_PROFILE_FILE, olderProfileFile } from './places.ts';

/**
 * Keep the profile of the node beside its settings, and leave a link to it where older versions look.
 *
 * A version that rewrites the profile replaces the link with a file of its own; that file is the later
 * word, so it is taken and the link is put back. Returns a line when a file was taken.
 */
export async function takeOlderProfile(directory: string): Promise<string[]> {
  const older = olderProfileFile(directory);
  const profile = path.join(directory, NODE_PROFILE_FILE);
  const held = await orNullWhenAbsent(() => lstat(older));
  if (held === null) {
    if ((await statOrNull(profile)) !== null && (await statOrNull(path.dirname(older))))
      await atomicSymlink(profile, older);
    return [];
  }
  if (!held.isFile()) return [];
  await mkdir(directory, { recursive: true });
  await writeFileAtomic(profile, await readFile(older), {
    mode: (await stat(older)).mode & 0o777,
    durability: 'directory',
  });
  await atomicSymlink(profile, older);
  return [`${older}: moved to ${profile}`];
}
