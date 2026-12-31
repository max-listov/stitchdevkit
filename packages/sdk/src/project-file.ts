import { chmod } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { lstatOrNull, readDirentsOrNull } from './fs-presence.ts';

/*
 * Files of a project are read by more than the account that wrote them: a command run as root and a
 * service that works under a user of its own share one checkout. `writeFileAtomic` makes a new file and
 * renames it over the old one, and without a mode that file is `0600` whatever stood there before.
 */

const FILE = 0o644;
const DIRECTORY = 0o755;

/** Replace a file of a project with the mode it has, or make it readable by every account (`0644`). */
export async function writeProjectFile(
  file: string,
  data: string | Uint8Array,
  options: { readonly durability?: 'none' | 'file' | 'directory' } = {},
): Promise<void> {
  const found = await lstatOrNull(file);
  await writeFileAtomic(file, data, {
    ...options,
    mode: found?.isFile() ? found.mode & 0o777 : FILE,
  });
}

/** Write a generated file, with the directories above it, readable by every account whatever the umask is. */
export async function writeGeneratedFile(
  file: string,
  data: string | Uint8Array,
  options: { readonly durability?: 'none' | 'file' | 'directory' } = {},
): Promise<void> {
  await mkdirExactMode(path.dirname(file), { mode: DIRECTORY, recursive: true });
  await writeFileAtomic(file, data, { ...options, mode: FILE });
}

/** Open a generated directory to every account: what an earlier writer or a strict umask closed. */
const ignoreRefused = (error: unknown): void => {
  if (!(error instanceof Error && 'code' in error && error.code === 'EPERM')) throw error;
};

export async function openGeneratedDirectory(directory: string): Promise<void> {
  const open = async (target: string, mode: number, wanted: number) => {
    if ((mode & wanted) !== wanted)
      // tolerates: a file of another account; only that account can open it.
      await chmod(target, (mode & 0o777) | wanted).catch(ignoreRefused);
  };
  const info = await lstatOrNull(directory);
  if (!info?.isDirectory()) return;
  await open(directory, info.mode, DIRECTORY);
  for (const entry of (await readDirentsOrNull(directory)) ?? []) {
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) await openGeneratedDirectory(target);
    const file = entry.isFile() ? await lstatOrNull(target) : null;
    if (file !== null) await open(target, file.mode, FILE);
  }
}
