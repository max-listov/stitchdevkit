import { constants, fstatSync, realpathSync } from 'node:fs';
import { type FileHandle, lstat, open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

// Linux O_PATH holds a directory for traversal without requiring directory listing rights.
const LINUX_O_PATH = 0o10000000;

/*
 * A child of a directory this process already holds open. Linux names it through the open
 * descriptor (`/proc/self/fd/N/child`), so nothing can swap the directory between the check and
 * the open. Darwin has no `/proc`: there the child is named by its path and opened with
 * `O_NOFOLLOW`, and the directory itself is held to the identity it was checked with, before
 * and after the open. What remains is narrower than Linux and named here: a directory swapped
 * for a link and restored between the open and the second check is not seen. It needs write
 * access to the tree being read, which on a node is the account that owns it.
 */

/** The name to open `child` of the held `directory` by. */
export function anchoredChild(
  location: string,
  directory: number,
  child: string,
  platform: NodeJS.Platform = process.platform,
): string {
  return platform === 'linux'
    ? `/proc/self/fd/${directory}/${child}`
    : path.join(location, child);
}

/**
 * Whether the held directory is `location` itself, reached through no symbolic link: on Linux
 * the descriptor's own path, elsewhere the path's real path and the same device and inode as the
 * descriptor.
 */
export async function heldDirectoryIs(
  directory: { readonly fd: number },
  location: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  // Synchronous: a held descriptor's path is asked on every anchored step (`lstatOrNullSync`).
  if (platform === 'linux')
    return realpathSync(`/proc/self/fd/${directory.fd}`) === location;
  if ((await realpath(location)) !== location) return false;
  const [held, named] = [fstatSync(directory.fd), await stat(location)];
  return held.dev === named.dev && held.ino === named.ino;
}

/** Read one file while holding the directories from the approved root to its parent. */
export async function withAnchoredFilePath<T>(
  root: string,
  relativeFile: string,
  read: (file: string) => Promise<T>,
  options: { allowLinkedRootAncestors?: boolean } = {},
): Promise<T> {
  const parts = relativeFile.split(path.sep);
  const leaf = parts.pop();
  if (!leaf || [leaf, ...parts].some((part) => !part || part === '.' || part === '..'))
    throw new Error('anchored-file-path-invalid');

  const flags =
    constants.O_DIRECTORY |
    constants.O_NOFOLLOW |
    (process.platform === 'linux' ? LINUX_O_PATH : constants.O_RDONLY);
  const location = path.resolve(root);
  let parent = { location, handle: await open(location, flags) };
  const directories = [parent];
  const verify = async () => {
    for (const directory of directories) {
      if (
        !(process.platform === 'linux' && options.allowLinkedRootAncestors
          ? await heldDirectoryHasSameIdentity(directory.handle, directory.location)
          : await heldDirectoryIs(directory.handle, directory.location))
      )
        throw new Error('anchored-file-directory-changed');
    }
  };
  try {
    for (const part of parts) {
      parent = {
        location: path.join(parent.location, part),
        handle: await open(anchoredChild(parent.location, parent.handle.fd, part), flags),
      };
      directories.push(parent);
    }
    await verify();
    const result = await read(anchoredChild(parent.location, parent.handle.fd, leaf));
    await verify();
    return result;
  } finally {
    await Promise.all(directories.map(({ handle }) => handle.close()));
  }
}

async function heldDirectoryHasSameIdentity(
  directory: FileHandle,
  location: string,
): Promise<boolean> {
  const [held, named] = await Promise.all([directory.stat(), lstat(location)]);
  return named.isDirectory() && held.dev === named.dev && held.ino === named.ino;
}
