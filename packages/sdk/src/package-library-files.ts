import { chmod, copyFile, mkdir, readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from './canonical-json.ts';

/**
 * Files read, hashed or copied at once. A library tree is thousands of small files, and handled
 * one after another it is round trips to the file system: measured on the SDK (1,681 source files,
 * 3,274 emitted), `cp` of the kept compilation took 2.0–2.3 s where batched copies take 0.1 s, and
 * the digests of the staged tree 0.3–0.7 s where batched reads take 0.1 s.
 */
const LIBRARY_FILE_BATCH = 64;

/** Run `action` over every item, a batch at a time; the first failure in order is the one raised. */
export async function inLibraryBatches<T>(
  items: readonly T[],
  action: (item: T) => Promise<void>,
): Promise<void> {
  for (let offset = 0; offset < items.length; offset += LIBRARY_FILE_BATCH) {
    const outcomes = await Promise.allSettled(
      items.slice(offset, offset + LIBRARY_FILE_BATCH).map(action),
    );
    for (const outcome of outcomes)
      if (outcome.status === 'rejected') throw outcome.reason;
  }
}

/** Every regular file below `root`, relative to it and sorted; an entry of another kind is refused. */
export async function libraryTreeFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue;
    const file = path.relative(root, path.join(entry.parentPath, entry.name));
    if (!entry.isFile()) throw new Error(`library-tree-unsafe-entry: ${file}`);
    files.push(file);
  }
  return files.sort();
}

/** The SHA-256 of every regular file below `root`, by its relative path. */
export async function libraryTreeDigests(root: string): Promise<Map<string, string>> {
  const files = await libraryTreeFiles(root);
  const digests = new Map<string, string>();
  await inLibraryBatches(files, async (file) => {
    digests.set(file, sha256Hex(await readFile(path.join(root, file))));
  });
  return digests;
}

/**
 * Copy the named files, relative paths, from one tree into another, creating the directories they
 * need. A copy keeps the file's mode and replaces a file already there, as `cp` does.
 */
export async function copyLibraryFiles(
  from: string,
  to: string,
  files: readonly string[],
): Promise<void> {
  const directories = [
    ...new Set(files.map((file) => path.dirname(path.join(to, file)))),
  ];
  for (const directory of directories.sort()) await mkdir(directory, { recursive: true });
  await inLibraryBatches(files, (file) =>
    copyFile(path.join(from, file), path.join(to, file)),
  );
}

/**
 * Copy a whole tree into a directory that does not exist yet: every directory with its mode, every
 * file with its own. A kept tree read back this way is the tree that was kept, not one shaped by
 * the umask of whoever reads it.
 */
export async function copyLibraryTree(from: string, to: string): Promise<void> {
  const directories: string[] = [];
  const files: string[] = [];
  for (const entry of await readdir(from, { recursive: true, withFileTypes: true })) {
    const relative = path.relative(from, path.join(entry.parentPath, entry.name));
    if (entry.isDirectory()) directories.push(relative);
    else if (entry.isFile()) files.push(relative);
    else throw new Error(`library-tree-unsafe-entry: ${relative}`);
  }
  await mkdir(to);
  for (const directory of directories.sort()) await mkdir(path.join(to, directory));
  await inLibraryBatches(files, (file) =>
    copyFile(path.join(from, file), path.join(to, file)),
  );
  await inLibraryBatches(['', ...directories], async (directory) =>
    chmod(
      path.join(to, directory),
      (await stat(path.join(from, directory))).mode & 0o7777,
    ),
  );
}
