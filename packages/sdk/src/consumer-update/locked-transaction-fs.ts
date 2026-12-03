import { randomUUID } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import { chmod, mkdir, open, rename, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from '../exact-mode-directory.ts';
import { writeFileExactMode } from '../exact-mode-file.ts';
import { isMissing } from '../fs-presence.ts';
import { assertConsumerPath } from './paths.ts';
import type { ConsumerUpdatePlan } from './schemas.ts';

const DEFAULT_FILE_MODE = 0o644;
const DEFAULT_DIRECTORY_MODE = 0o755;

type FileSnapshot = {
  file: string;
  content: Uint8Array | null;
  mode: number | null;
};

export async function snapshotDirectoryModes(
  consumerRoot: string,
  directories: Iterable<string>,
): Promise<Map<string, number>> {
  const resolvedRoot = path.resolve(consumerRoot);
  const rootPrefix = `${resolvedRoot}${path.sep}`;
  const modes = new Map<string, number>();
  for (const directory of directories) {
    let current = path.resolve(directory);
    for (;;) {
      if (current !== resolvedRoot && !current.startsWith(rootPrefix)) break;
      if (modes.has(current)) break;
      try {
        const info = await stat(current);
        if (info.isDirectory()) modes.set(current, info.mode & 0o7777);
      } catch (error) {
        /* tolerates: ancestor directory that does not exist yet before the update. */
        if (!isMissing(error)) throw error;
      }
      if (current === resolvedRoot) break;
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }
  return modes;
}

export async function ensureRestoredDirectory(
  consumerRoot: string,
  directory: string,
  directoryModes: ReadonlyMap<string, number>,
): Promise<boolean> {
  const resolvedRoot = path.resolve(consumerRoot);
  const resolvedDirectory = path.resolve(directory);
  const missing: string[] = [];
  let current = resolvedDirectory;
  for (;;) {
    try {
      await stat(current);
      break;
    } catch (error) {
      /* tolerates: directory removed during the update that rollback must recreate. */
      if (!isMissing(error)) throw error;
    }
    missing.push(current);
    if (current === resolvedRoot) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  for (const ancestor of missing.reverse()) {
    await assertConsumerPath(consumerRoot, ancestor, 'rollback directory');
    const mode = directoryModes.get(ancestor) ?? DEFAULT_DIRECTORY_MODE;
    await mkdirExactMode(ancestor, { mode, recursive: false });
  }
  return missing.length > 0;
}

async function readBytesAndMode(
  file: string,
): Promise<{ content: Uint8Array; mode: number }> {
  const handle: FileHandle = await open(file, 'r');
  try {
    const info = await handle.stat();
    const content = await handle.readFile();
    return { content, mode: info.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

export async function snapshotFile(file: string): Promise<FileSnapshot> {
  try {
    const { content, mode } = await readBytesAndMode(file);
    return { file, content, mode };
  } catch (error) {
    /* tolerates: controlled file that does not exist yet before the update. */
    if (isMissing(error)) return { file, content: null, mode: null };
    throw error;
  }
}

async function ensureParentDirectory(
  directory: string,
  createdDirectories: Set<string>,
): Promise<void> {
  const resolvedDirectory = path.resolve(directory);
  const firstCreated = await mkdir(resolvedDirectory, { recursive: true });
  if (firstCreated === undefined) return;
  let current = resolvedDirectory;
  const stop = path.resolve(firstCreated);
  for (;;) {
    createdDirectories.add(current);
    if (current === stop) break;
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
}

async function writeAtomicFile(
  file: string,
  content: string | Uint8Array,
  mode: number,
): Promise<void> {
  const temporary = `${file}.${process.pid}.${randomUUID()}.next`;
  try {
    await writeFileExactMode(temporary, content, { mode, flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function publishText(
  consumerRoot: string,
  file: string,
  content: string,
  existingMode: number | null,
  createdDirectories: Set<string>,
): Promise<void> {
  await assertConsumerPath(consumerRoot, file, 'publish path');
  await ensureParentDirectory(path.dirname(file), createdDirectories);
  await writeAtomicFile(file, content, existingMode ?? DEFAULT_FILE_MODE);
}

export async function publishCopy(
  consumerRoot: string,
  source: string,
  target: string,
  existingMode: number | null,
  createdDirectories: Set<string>,
): Promise<void> {
  await assertConsumerPath(consumerRoot, target, 'publish path');
  await ensureParentDirectory(path.dirname(target), createdDirectories);
  const { content, mode } = await readBytesAndMode(source);
  await writeAtomicFile(target, content, existingMode ?? mode);
}

export async function restoreTransactionFiles(
  consumerRoot: string,
  snapshots: readonly FileSnapshot[],
  mutatedFiles: ReadonlySet<string>,
  createdDirectories: ReadonlySet<string>,
  removedDirectories: ReadonlyMap<string, number>,
  directoryModes: ReadonlyMap<string, number>,
): Promise<unknown[]> {
  const errors: unknown[] = [];
  for (const [directory, mode] of [...removedDirectories.entries()].sort(
    ([left], [right]) => left.length - right.length,
  )) {
    try {
      await assertConsumerPath(consumerRoot, directory, 'rollback directory');
      const created = await ensureRestoredDirectory(
        consumerRoot,
        directory,
        directoryModes,
      );
      if (!created) await chmod(directory, mode);
    } catch (restoreError) {
      errors.push(restoreError);
    }
  }
  for (const entry of [...snapshots].reverse()) {
    if (!mutatedFiles.has(entry.file)) continue;
    try {
      await assertConsumerPath(consumerRoot, entry.file, 'rollback path');
      if (entry.content === null) {
        await rm(entry.file, { force: true });
      } else {
        await ensureRestoredDirectory(
          consumerRoot,
          path.dirname(entry.file),
          directoryModes,
        );
        await writeAtomicFile(entry.file, entry.content, entry.mode ?? DEFAULT_FILE_MODE);
      }
    } catch (restoreError) {
      errors.push(restoreError);
    }
  }
  const resolvedRoot = path.resolve(consumerRoot);
  const rootPrefix = `${resolvedRoot}${path.sep}`;
  for (const directory of [...createdDirectories].sort(
    (left, right) => right.length - left.length,
  )) {
    const resolvedDirectory = path.resolve(directory);
    if (resolvedDirectory === resolvedRoot || !resolvedDirectory.startsWith(rootPrefix))
      continue;
    try {
      await assertConsumerPath(consumerRoot, resolvedDirectory, 'rollback directory');
      await rmdir(resolvedDirectory);
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      /* tolerates: non-empty or already removed directory during rollback cleanup. */
      if (code !== 'ENOTEMPTY' && !isMissing(error)) errors.push(error);
    }
  }
  return errors;
}

/** A directory a retired file leaves empty goes with it; the consumer's root, and anything with content, stays. */
export async function removeEmptiedDirectories(
  plan: ConsumerUpdatePlan,
  retired: readonly string[],
  createdDirectories: ReadonlySet<string>,
  removedDirectories: Map<string, number>,
  directoryModes: Map<string, number>,
): Promise<void> {
  const resolvedRoot = path.resolve(plan.consumerRoot);
  const rootPrefix = `${resolvedRoot}${path.sep}`;
  const directories = new Set(retired.map((file) => path.resolve(path.dirname(file))));
  for (const directory of [...directories].sort((a, b) => b.length - a.length)) {
    if (directory === resolvedRoot || !directory.startsWith(rootPrefix)) continue;
    await assertConsumerPath(plan.consumerRoot, directory, 'retired directory');
    let mode: number;
    try {
      mode = (await stat(directory)).mode & 0o7777;
    } catch (error) {
      /* tolerates: already absent directory left by retired files. */
      if (isMissing(error)) continue;
      throw error;
    }
    try {
      await rmdir(directory);
      if (!createdDirectories.has(directory)) {
        removedDirectories.set(directory, mode);
        directoryModes.set(directory, mode);
      }
    } catch (error) {
      const code = error instanceof Error && 'code' in error ? error.code : undefined;
      /* tolerates: non-empty or already absent directory left by retired files. */
      if (code !== 'ENOTEMPTY' && !isMissing(error)) throw error;
    }
  }
}
