import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { assertConsumerPath, consumerPath } from '../../../src/consumer-update/paths.ts';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import { writeProjectFile } from '../../../src/project-file.ts';
import { shellQuote } from '../../../src/shell-quote.ts';
import {
  inspectSingleOrThrow,
  listDevkitEntries,
  NPM_UPDATE_BACKUP_FILES_DIR,
  NPM_UPDATE_BACKUP_GITIGNORE,
  NPM_UPDATE_BACKUP_JOURNAL_FILE,
  NPM_UPDATE_BACKUP_PREFIX,
  NPM_UPDATE_BACKUP_SCHEMA,
  NPM_UPDATE_CLEANUP_PREFIX,
  NPM_UPDATE_PREPARING_PREFIX,
  type NpmUpdateBackupJournal,
  NpmUpdateBackupJournalSchema,
  toPosixRelative,
  unrecoverableBackupError,
  validateJournalEntries,
} from './npm-update-backup-inspect.ts';

interface NpmUpdateModuleTarget {
  installRoot: string;
  modulesPath: string;
  backupPath: string;
  existed: boolean;
}

export interface CreatedNpmUpdateBackup {
  backupRoot: string;
  journal: NpmUpdateBackupJournal;
  moduleTargets: NpmUpdateModuleTarget[];
}

async function assertSameFilesystem(stagingRoot: string, root: string): Promise<void> {
  const [stagingStat, rootStat] = await Promise.all([stat(stagingRoot), stat(root)]);
  if (stagingStat.dev !== rootStat.dev) {
    throw new Error(
      `consumer-update-staging-other-filesystem: ${stagingRoot} and ${root} are on different filesystems; cannot atomically move node_modules aside and back`,
    );
  }
}

/**
 * Snapshot controlled consumer files and module targets into a preparing directory, write
 * `.gitignore` (ignoring every backup entry from Git scans) and `recovery.json` atomically,
 * and rename it into the consumer's `.npm-update-backup-<id>` directory before any mutation touches the
 * consumer tree. Moved `node_modules` directories keep the basename `node_modules` under
 * `modules-<index>/node_modules` so filesystem walkers also skip them unconditionally.
 */
export async function createNpmUpdateBackup(input: {
  consumerRoot: string;
  targetVersion: string;
  files: readonly string[];
  installRoots: readonly string[];
}): Promise<CreatedNpmUpdateBackup> {
  const id = randomUUID();
  const devkitDir = path.join(input.consumerRoot, '.devkit');
  const preparingRoot = path.join(devkitDir, `${NPM_UPDATE_PREPARING_PREFIX}${id}`);
  const backupRoot = path.join(devkitDir, `${NPM_UPDATE_BACKUP_PREFIX}${id}`);
  await mkdir(path.join(preparingRoot, NPM_UPDATE_BACKUP_FILES_DIR), { recursive: true });

  try {
    /* Exclude the entire backup directory from Git enumeration (`listGitWorkTreeFiles`) immediately. */
    await writeFileAtomic(path.join(preparingRoot, NPM_UPDATE_BACKUP_GITIGNORE), '*\n', {
      mode: 0o600,
    });

    const fileEntries: NpmUpdateBackupJournal['files'] = [];
    const uniqueFiles = [...new Set(input.files)];
    for (const [index, file] of uniqueFiles.entries()) {
      await assertConsumerPath(input.consumerRoot, file, 'backup snapshot path');
      const relative = toPosixRelative(input.consumerRoot, file);
      const fileStat = await lstatOrNull(file);
      if (fileStat === null) {
        fileEntries.push({ relative, existed: false, backupFile: null });
        continue;
      }
      if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
        throw new Error(`consumer-update-backup-non-regular-file: ${relative}`);
      }
      const backupFile = `${NPM_UPDATE_BACKUP_FILES_DIR}/${index}`;
      await copyFile(file, path.join(preparingRoot, backupFile));
      fileEntries.push({ relative, existed: true, backupFile });
    }

    const moduleTargets: NpmUpdateModuleTarget[] = [];
    const moduleEntries: NpmUpdateBackupJournal['modules'] = [];
    for (const [index, installRoot] of input.installRoots.entries()) {
      const modulesPath = path.join(installRoot, 'node_modules');
      await assertConsumerPath(input.consumerRoot, modulesPath, 'install modules');
      const modulesStat = await lstatOrNull(modulesPath);
      const existed = modulesStat !== null;
      const slotDir = `modules-${index}`;
      if (modulesStat !== null) {
        if (modulesStat.isSymbolicLink() || !modulesStat.isDirectory()) {
          throw new Error(
            `consumer-update-backup-non-directory-modules: ${toPosixRelative(input.consumerRoot, modulesPath)}`,
          );
        }
        await assertSameFilesystem(preparingRoot, installRoot);
        await mkdir(path.join(preparingRoot, slotDir), { recursive: true });
      }
      const backupDir = `${slotDir}/node_modules`;
      moduleTargets.push({
        installRoot,
        modulesPath,
        backupPath: path.join(backupRoot, backupDir),
        existed,
      });
      moduleEntries.push({
        relative: toPosixRelative(input.consumerRoot, modulesPath),
        existed,
        backupDir,
      });
    }

    const journal: NpmUpdateBackupJournal = NpmUpdateBackupJournalSchema.parse({
      schema: NPM_UPDATE_BACKUP_SCHEMA,
      targetVersion: input.targetVersion,
      files: fileEntries,
      modules: moduleEntries,
    });
    await writeFileAtomic(
      path.join(preparingRoot, NPM_UPDATE_BACKUP_JOURNAL_FILE),
      `${JSON.stringify(journal, null, 2)}\n`,
      { mode: 0o600 },
    );
    await rename(preparingRoot, backupRoot);
    return { backupRoot, journal, moduleTargets };
  } catch (error) {
    await rm(preparingRoot, { recursive: true, force: true });
    throw error;
  }
}

/**
 * Mark an active backup directory committed by renaming it to `.npm-update-cleanup-<id>`
 * before recursively deleting it, so a crash mid-deletion never rolls back a completed update.
 */
export async function commitAndRemoveNpmUpdateBackup(
  consumerRoot: string,
  backupRoot: string,
): Promise<void> {
  const cleanupRoot = path.join(
    consumerRoot,
    '.devkit',
    `${NPM_UPDATE_CLEANUP_PREFIX}${randomUUID()}`,
  );
  await rename(backupRoot, cleanupRoot);
  await rm(cleanupRoot, { recursive: true, force: true });
}

/**
 * Idempotently restore snapshotted files and moved-aside `node_modules` from a validated
 * the consumer's `.npm-update-backup-<id>` directory directory, then atomically retire the backup directory.
 */
export async function restoreNpmUpdateBackup(
  consumerRoot: string,
  backupRoot: string,
  journal: NpmUpdateBackupJournal,
): Promise<void> {
  const validationError = await validateJournalEntries(consumerRoot, backupRoot, journal);
  if (validationError !== null) {
    throw new Error(`consumer-update-npm-incomplete-backup: ${validationError}`);
  }

  for (const entry of [...journal.files].reverse()) {
    const target = consumerPath(consumerRoot, entry.relative, 'recovery file');
    await assertConsumerPath(consumerRoot, target, 'recovery file');
    if (!entry.existed) {
      await rm(target, { force: true });
      continue;
    }
    if (entry.backupFile === null) {
      throw new Error(
        `consumer-update-npm-incomplete-backup: missing backupFile for ${entry.relative}`,
      );
    }
    const content = await readFile(path.join(backupRoot, entry.backupFile));
    await mkdir(path.dirname(target), { recursive: true });
    await writeProjectFile(target, content);
  }

  for (const entry of [...journal.modules].reverse()) {
    const target = consumerPath(consumerRoot, entry.relative, 'recovery node_modules');
    await assertConsumerPath(consumerRoot, target, 'recovery node_modules');
    const source = path.join(backupRoot, entry.backupDir);
    const sourceStat = await lstatOrNull(source);
    if (entry.existed) {
      if (sourceStat !== null) {
        await rm(target, { recursive: true, force: true });
        await mkdir(path.dirname(target), { recursive: true });
        await rename(source, target);
      }
    } else {
      await rm(target, { recursive: true, force: true });
    }
  }

  await commitAndRemoveNpmUpdateBackup(consumerRoot, backupRoot);
}

/**
 * Read-only check used by `--check` dry-runs: refuse when any leftover `.npm-update-backup-*`
 * directory is present so previews never plan against half-rewritten crash state.
 */
export async function assertNoLeftoverNpmBackup(consumerRoot: string): Promise<void> {
  const { devkitDir, backups } = await listDevkitEntries(consumerRoot);
  const inspected = await inspectSingleOrThrow(consumerRoot, devkitDir, backups);
  if (inspected === null) return;
  if (inspected.kind === 'recoverable') {
    throw new Error(
      `consumer-update-npm-incomplete-backup: interrupted npm update backup found at ${inspected.relative}; dry-run (--check) does not restore files. Run \`devkit consumer-update ${shellQuote(consumerRoot)}\` to restore the backup and retry the update.`,
    );
  }
  throw unrecoverableBackupError(consumerRoot, inspected);
}

/**
 * Detect and recover any leftover npm update state in the consumer's DevKit directory while holding the
 * exclusive consumer update lock: sweep pre-mutation `.npm-update-preparing-*` and
 * post-commit `.npm-update-cleanup-*` directories, atomically restore a single valid
 * `.npm-update-backup-*` journal, and refuse with exact recovery instructions otherwise.
 */
export async function recoverLeftoverNpmBackups(
  consumerRoot: string,
): Promise<{ recoveredBackup: string | null }> {
  const { devkitDir, backups, preparing, cleanups } =
    await listDevkitEntries(consumerRoot);
  for (const name of [...preparing, ...cleanups]) {
    await rm(path.join(devkitDir, name), { recursive: true, force: true });
  }
  const inspected = await inspectSingleOrThrow(consumerRoot, devkitDir, backups);
  if (inspected === null) return { recoveredBackup: null };
  if (inspected.kind === 'unrecoverable') {
    throw unrecoverableBackupError(consumerRoot, inspected);
  }
  await restoreNpmUpdateBackup(consumerRoot, inspected.backupPath, inspected.journal);
  return { recoveredBackup: inspected.relative };
}
