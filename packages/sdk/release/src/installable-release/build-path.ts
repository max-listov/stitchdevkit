import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import path from 'node:path';
import { InstallableReleaseError } from './error.ts';

/** A JavaScript engine keeps its strings in one of these two. */
const ENCODINGS = ['utf8', 'utf16le'] as const;

/**
 * Where a program of `bun build --compile` sees its own files, on macOS and Linux and on Windows. Bun
 * writes both into every program, and neither is a folder of a disk, so `/$bunfs/root/tool` does not
 * name `/root`.
 */
const INSIDE_A_PROGRAM = ['/$bunfs', 'B:/~BUN'] as const;

/** The text goes on with the same name: `/root` in `coll/root.res` and `/rootdir` is another file. */
const SAME_NAME = /^[.-]*[A-Za-z0-9_]/;
/** Enough of the text after a folder to see whether its name goes on. */
const AHEAD = 8;

function names(bytes: Buffer, folder: string): boolean {
  return ENCODINGS.some((encoding) => {
    const wanted = Buffer.from(folder, encoding);
    const inside = INSIDE_A_PROGRAM.map((root) => Buffer.from(root, encoding));
    const ahead = Buffer.byteLength('.'.repeat(AHEAD), encoding);
    for (let at = bytes.indexOf(wanted); at !== -1; at = bytes.indexOf(wanted, at + 1)) {
      const end = at + wanted.length;
      if (
        !inside.some((root) =>
          bytes.subarray(Math.max(0, at - root.length), at).equals(root),
        ) &&
        !SAME_NAME.test(bytes.toString(encoding, end, end + ahead))
      )
        return true;
    }
    return false;
  });
}

async function namesFolder(
  file: string,
  folders: readonly string[],
): Promise<string | undefined> {
  const found = await lstat(file);
  const bytes = found.isSymbolicLink()
    ? Buffer.from(await readlink(file))
    : found.isFile()
      ? await readFile(file)
      : Buffer.alloc(0);
  return folders.find((folder) => names(bytes, folder));
}

/**
 * Refuse a built file, or a folder with everything in it, that names a folder of the computer it was
 * built on: a program says it in its stack traces, and an archive of it would publish it. Look before
 * the files are packed, because a compressed archive hides its text.
 */
export async function refuseBuildPath(options: {
  /** A program, or an app as a folder. */
  readonly path: string;
  /** The home folder and the checkout of the build, as absolute paths. */
  readonly folders: readonly string[];
}): Promise<void> {
  const folders = options.folders.map((folder) => path.resolve(folder));
  if (folders.length === 0 || folders.includes(path.parse(options.path).root || '/'))
    throw new InstallableReleaseError(
      'installable-release-declaration-invalid',
      'refuseBuildPath needs the folders of the build, and the root of the disk is none',
    );
  const files = (await lstat(options.path)).isDirectory()
    ? (await readdir(options.path, { recursive: true })).map((name) =>
        path.join(options.path, name),
      )
    : [options.path];
  /* One by one: a program is a hundred megabytes, and all of them together are the memory of the build. */
  for (const file of files.toSorted()) {
    const folder = await namesFolder(file, folders);
    if (folder !== undefined)
      throw new InstallableReleaseError(
        'installable-release-build-path',
        `${file} names ${folder}, a folder of the computer it was built on`,
      );
  }
}
