import { constants, type Stats } from 'node:fs';
import {
  chmod,
  copyFile,
  type FileHandle,
  lstat,
  open,
  readdir,
  rm,
} from 'node:fs/promises';
import path from 'node:path';
import { mapConcurrently } from 'stitchkit/primitives';
import { readBoundedRegularFile } from './bounded-file.ts';
import { sha256Hex } from './canonical-json.ts';
import {
  commandText,
  requireExitZero,
  runFiniteCommand,
  TAR_ENVIRONMENT,
  TAR_EXECUTABLE,
} from './command.ts';
import { writeFileExactMode } from './exact-mode-file.ts';
import { fileSha256 } from './file-sha256.ts';
import { type FileSnapshotPolicy, fileChangedDuringRead } from './file-snapshot.ts';
import { acquireRunScratch } from './run-scratch.ts';
import { Sha256HexSchema } from './wire-primitives.ts';

/** Files compared at once: enough to hide the file system's latency, few enough to stay under its descriptor limits. */
const FILES_COMPARED_AT_ONCE = 32;

/** List every regular archive-owned file under `root`, sorted; rejects symlinks and non-regular entries. */
export async function listSdkOwnedFiles(
  root: string,
  options: { bunMetadata?: boolean } = {},
): Promise<string[]> {
  const bunMetadata = options.bunMetadata ?? false;
  const found: string[] = [];
  let entries = 0;
  const visit = async (relative: string): Promise<void> => {
    const status = await lstat(path.join(root, relative));
    if (!status.isDirectory() || status.isSymbolicLink())
      throw new Error('devkit-sdk-owned-directory-not-regular');
    for (const entry of await readdir(path.join(root, relative), {
      withFileTypes: true,
    })) {
      if (++entries > 65_536) throw new Error('devkit-sdk-owned-entry-budget-exceeded');
      if (!relative && entry.name === 'node_modules') continue;
      const file = path.join(relative, entry.name);
      if (entry.isSymbolicLink())
        throw new Error(`devkit-sdk-owned-file-symlink: ${file}`);
      // Bun 1.4.4 records tarball integrity beside installed package files. It is not
      // archive-owned code; only the root's regular, bounded SRI marker is metadata.
      if (bunMetadata && !relative && entry.name === '.bun-tag' && entry.isFile()) {
        const tag = await readBoundedRegularFile(path.join(root, file), 95, {
          sharedInode: true,
        });
        if (/^sha512-[A-Za-z0-9+/]{86}==$/.test(tag)) continue;
      }
      if (entry.isDirectory()) await visit(file);
      else if (entry.isFile()) found.push(file);
      else throw new Error(`devkit-sdk-owned-file-not-regular: ${file}`);
    }
  };
  await visit('');
  return found.sort();
}

async function readHandleBytes(
  handle: FileHandle,
  metadata: Stats,
  filePath: string,
  options: FileSnapshotPolicy = {},
): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(metadata.size);
  if (metadata.size > 0) {
    const chunkSize = metadata.size > 1024 * 1024 ? 1024 * 1024 : 64 * 1024;
    let offset = 0;
    while (offset < metadata.size) {
      const toRead = Math.min(chunkSize, metadata.size - offset);
      const { bytesRead } = await handle.read(bytes, offset, toRead, offset);
      if (bytesRead === 0) throw new Error(`File changed while hashing: ${filePath}`);
      offset += bytesRead;
    }
  }
  const after = await handle.stat();
  if (fileChangedDuringRead(metadata, after, options))
    throw new Error(`File changed while hashing: ${filePath}`);
  return bytes;
}

async function compareRegularFiles(
  installedFile: string,
  approvedFile: string,
): Promise<string | null> {
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const [installedOpen, approvedOpen] = await Promise.allSettled([
    open(installedFile, flags),
    open(approvedFile, flags),
  ]);
  if (installedOpen.status === 'rejected') {
    if (approvedOpen.status === 'fulfilled') await approvedOpen.value.close();
    throw installedOpen.reason;
  }
  if (approvedOpen.status === 'rejected') {
    await installedOpen.value.close();
    throw approvedOpen.reason;
  }
  const installedHandle = installedOpen.value;
  const approvedHandle = approvedOpen.value;
  try {
    const [installed, approved] = await Promise.all([
      installedHandle.stat(),
      approvedHandle.stat(),
    ]);
    if (!installed.isFile())
      throw new Error(`File digest requires a regular file: ${installedFile}`);
    if (!approved.isFile())
      throw new Error(`File digest requires a regular file: ${approvedFile}`);
    if (installed.size !== approved.size)
      return `${installed.size} bytes installed, ${approved.size} approved`;
    const [installedBytes, approvedBytes] = await Promise.all([
      // Bun's package store shares inodes: linking another install changes ctime,
      // while the approved bytes, size and write timestamp remain unchanged.
      readHandleBytes(installedHandle, installed, installedFile, { sharedInode: true }),
      readHandleBytes(approvedHandle, approved, approvedFile),
    ]);
    if (Buffer.compare(installedBytes, approvedBytes) === 0) return null;
    const installedDigest = sha256Hex(installedBytes);
    const approvedDigest = sha256Hex(approvedBytes);
    return `digest ${installedDigest.slice(0, 12)} installed, ${approvedDigest.slice(0, 12)} approved`;
  } finally {
    await Promise.all([installedHandle.close(), approvedHandle.close()]);
  }
}

/** Match archive-owned SDK bytes; the package manager's dependencies live outside this proof. */
export async function assertInstalledSdkFiles(
  installedRoot: string,
  expectedRoot: string,
  options: { expectedFiles?: readonly string[] } = {},
): Promise<void> {
  const expected = options.expectedFiles ?? (await listSdkOwnedFiles(expectedRoot));
  const installed = await listSdkOwnedFiles(installedRoot, {
    bunMetadata: !expected.includes('.bun-tag'),
  });
  if (
    installed.length !== expected.length ||
    installed.some((file, index) => file !== expected[index])
  ) {
    const expectedSet = new Set(expected);
    const installedSet = new Set(installed);
    const missing = expected.filter((file) => !installedSet.has(file));
    const extra = installed.filter((file) => !expectedSet.has(file));
    throw new Error('devkit-sdk-owned-file-set-mismatch', {
      cause: {
        missing: missing.slice(0, 32),
        extra: extra.slice(0, 32),
        missingCount: missing.length,
        extraCount: extra.length,
      },
    });
  }
  // A file costs several round trips to the file system, so a package of thousands is not compared one
  // file after another. The verdict is still the first file in listing order.
  await mapConcurrently(expected, {
    limit: FILES_COMPARED_AT_ONCE,
    run: async (relative) => {
      const difference = await compareRegularFiles(
        path.join(installedRoot, relative),
        path.join(expectedRoot, relative),
      );
      if (difference !== null)
        throw new Error(`devkit-sdk-owned-file-corrupt: ${relative} (${difference})`);
    },
  });
}

/**
 * Freeze the approved bytes before inspecting any member or executing any package module: the
 * archive is copied into a private scratch, its digest is checked on that copy, and every
 * listing and the extraction read that copy, so a replacement of the public input after the
 * check changes nothing. A member that escapes the package, repeats a name or is not a regular
 * file or directory refuses the whole archive. Dependencies belong to the package manager, so an
 * archive that carries `node_modules` is refused.
 */
export async function extractFrozenPackageArchive(
  input: {
    archivePath: string;
    expectedSha256: string;
    prefix?: string;
    /** Owning callers may confine the extraction to their writable state directory. */
    scratchBase?: string;
  },
  execute: typeof runFiniteCommand = runFiniteCommand,
) {
  const expected = Sha256HexSchema.parse(input.expectedSha256);
  const scratch = await acquireRunScratch({
    prefix: input.prefix ?? 'devkit-frozen-package',
    ...(input.scratchBase ? { base: input.scratchBase } : {}),
  });
  const archive = path.join(scratch.root, 'approved.tgz');
  const tar = (args: string[]) =>
    execute({
      argv: [TAR_EXECUTABLE, ...args],
      cwd: scratch.root,
      environment: { declared: TAR_ENVIRONMENT },
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 16 * 1024 * 1024 } },
      timeoutMs: 120_000,
    });
  try {
    const source = await lstat(input.archivePath);
    if (!source.isFile() || source.isSymbolicLink())
      throw new Error('devkit-frozen-archive-not-regular');
    await copyFile(input.archivePath, archive, constants.COPYFILE_EXCL);
    await chmod(archive, 0o600);
    const digest = await fileSha256(archive);
    if (digest !== expected)
      throw new Error(
        `devkit-frozen-archive-digest-mismatch: ${path.basename(input.archivePath)} is ${digest}, expected ${expected}`,
      );
    /* Two listings and the extraction read the members, so the bytes are decompressed once. */
    const members = path.join(scratch.root, 'approved.tar');
    await writeFileExactMode(members, Bun.gunzipSync(await Bun.file(archive).bytes()), {
      mode: 0o600,
    });
    await rm(archive);
    const listed = await tar(['-tf', members]);
    requireExitZero(listed, 'Frozen package archive listing');
    const paths = commandText(listed, 'stdout', { trim: true }).split('\n');
    if (
      paths.length > 65_536 ||
      new Set(paths).size !== paths.length ||
      paths.some((entry) => {
        const relative = entry.endsWith('/') ? entry.slice(0, -1) : entry;
        return (
          (relative !== 'package' && !relative.startsWith('package/')) ||
          relative.includes('\\') ||
          relative.split('/').some((part) => !part || part === '..' || part === '.')
        );
      })
    )
      throw new Error('devkit-frozen-archive-path-invalid');
    const modes = await tar(['-tvf', members]);
    requireExitZero(modes, 'Frozen package archive entry types');
    const entries = commandText(modes, 'stdout', { trim: true }).split('\n');
    if (entries.length !== paths.length || entries.some((entry) => !/^[-d]/.test(entry)))
      throw new Error('devkit-frozen-archive-entry-not-regular');
    // Both listings traverse these frozen bytes in archive order. Keep archive modes,
    // because an ordinary extraction may remove permissions under the caller's umask.
    const memberModes = new Map(
      paths.map((member, index) => [member, entries[index]?.slice(0, 10) ?? '']),
    );
    requireExitZero(await tar(['-xf', members]), 'Frozen package archive extraction');
    await rm(members);
    const root = path.join(scratch.root, 'package');
    if ((await readdir(root)).includes('node_modules'))
      throw new Error('devkit-frozen-archive-contains-node-modules');
    return { root, scratch, memberModes };
  } catch (error) {
    await scratch.release();
    throw error;
  }
}

export type FrozenPackageArchive = Awaited<
  ReturnType<typeof extractFrozenPackageArchive>
>;
