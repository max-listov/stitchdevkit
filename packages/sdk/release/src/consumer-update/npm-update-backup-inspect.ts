import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import { assertConsumerPath, consumerPath } from '../../../src/consumer-update/paths.ts';
import { isMissing, lstatOrNull } from '../../../src/fs-presence.ts';
import { shellQuote } from '../../../src/shell-quote.ts';

export const NPM_UPDATE_BACKUP_PREFIX = '.npm-update-backup-';
export const NPM_UPDATE_PREPARING_PREFIX = '.npm-update-preparing-';
export const NPM_UPDATE_CLEANUP_PREFIX = '.npm-update-cleanup-';
export const NPM_UPDATE_BACKUP_JOURNAL_FILE = 'recovery.json';
export const NPM_UPDATE_BACKUP_FILES_DIR = 'files';
export const NPM_UPDATE_BACKUP_GITIGNORE = '.gitignore';
export const NPM_UPDATE_BACKUP_SCHEMA = 'consumer-npm-update-backup/v1';
/** The consumer's DevKit directory that holds the update lock, receipts and these backups. */
const DEVKIT_DIRECTORY = '.devkit';

const RECOVERY_JOURNAL_MAX_BYTES = 1024 * 1024;
const BACKUP_FILE_PATTERN = /^files\/[0-9]+$/;
const LEGACY_BACKUP_MODULE_PATTERN = /^node_modules-[0-9]+$/;
const BACKUP_MODULE_SLOT_PATTERN = /^modules-[0-9]+$/;
const BACKUP_MODULE_PATTERN = /^(?:modules-[0-9]+\/node_modules|node_modules-[0-9]+)$/;

const BackupFileEntrySchema = z.strictObject({
  relative: z.string().min(1),
  existed: z.boolean(),
  backupFile: z.string().min(1).nullable(),
});
const BackupModuleEntrySchema = z.strictObject({
  relative: z.string().min(1),
  existed: z.boolean(),
  backupDir: z.string().min(1),
});
export const NpmUpdateBackupJournalSchema = z.strictObject({
  schema: z.literal(NPM_UPDATE_BACKUP_SCHEMA),
  targetVersion: z.string().min(1),
  files: z.array(BackupFileEntrySchema),
  modules: z.array(BackupModuleEntrySchema),
});
export type NpmUpdateBackupJournal = z.infer<typeof NpmUpdateBackupJournalSchema>;

export type UnrecoverableBackup = {
  kind: 'unrecoverable';
  name: string;
  relative: string;
  backupPath: string;
  reason: string;
  movedModuleDirs: string[];
};
export type InspectedBackup =
  | {
      kind: 'recoverable';
      name: string;
      relative: string;
      backupPath: string;
      journal: NpmUpdateBackupJournal;
    }
  | UnrecoverableBackup;

export const toPosixRelative = (root: string, file: string): string =>
  path.relative(root, file).split(path.sep).join('/');

const isInsideBackupNamespace = (relative: string): boolean =>
  relative === DEVKIT_DIRECTORY ||
  [NPM_UPDATE_BACKUP_PREFIX, NPM_UPDATE_PREPARING_PREFIX, NPM_UPDATE_CLEANUP_PREFIX].some(
    (prefix) => relative.startsWith(`${DEVKIT_DIRECTORY}/${prefix}`),
  );

export async function listDevkitEntries(consumerRoot: string) {
  const devkitDir = path.join(consumerRoot, DEVKIT_DIRECTORY);
  const entries = await readdir(devkitDir).catch((error: unknown) => {
    if (isMissing(error)) return [];
    throw error;
  });
  const sorted = [...entries].sort();
  return {
    devkitDir,
    backups: sorted.filter((name) => name.startsWith(NPM_UPDATE_BACKUP_PREFIX)),
    preparing: sorted.filter((name) => name.startsWith(NPM_UPDATE_PREPARING_PREFIX)),
    cleanups: sorted.filter((name) => name.startsWith(NPM_UPDATE_CLEANUP_PREFIX)),
  };
}

async function listMovedModuleDirs(backupPath: string): Promise<string[]> {
  const entries = await readdir(backupPath).catch((error: unknown) => {
    // tolerates: non-directory or unreadable backup entry while building refusal guidance.
    if (isMissing(error)) return [];
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    if (code === 'ENOTDIR' || code === 'EACCES') return [];
    throw error;
  });
  const found: string[] = [];
  for (const name of [...entries].sort()) {
    if (LEGACY_BACKUP_MODULE_PATTERN.test(name)) {
      found.push(name);
      continue;
    }
    if (BACKUP_MODULE_SLOT_PATTERN.test(name)) {
      const nested = `${name}/node_modules`;
      const nestedStat = await lstatOrNull(path.join(backupPath, nested));
      if (
        nestedStat !== null &&
        !nestedStat.isSymbolicLink() &&
        nestedStat.isDirectory()
      ) {
        found.push(nested);
      }
    }
  }
  return found;
}

async function resolveSafeTarget(
  consumerRoot: string,
  relative: string,
  field: string,
): Promise<{ ok: true; target: string } | { ok: false; error: string }> {
  if (isInsideBackupNamespace(relative)) {
    return { ok: false, error: `invalid ${field} target ${relative}` };
  }
  try {
    const target = consumerPath(consumerRoot, relative, field);
    await assertConsumerPath(consumerRoot, target, field);
    return { ok: true, target };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export async function validateJournalEntries(
  consumerRoot: string,
  backupPath: string,
  journal: NpmUpdateBackupJournal,
): Promise<string | null> {
  const seenFiles = new Set<string>();
  for (const entry of journal.files) {
    if (seenFiles.has(entry.relative)) return `duplicate file entry ${entry.relative}`;
    seenFiles.add(entry.relative);
    const resolved = await resolveSafeTarget(
      consumerRoot,
      entry.relative,
      'recovery file',
    );
    if (!resolved.ok) return resolved.error;
    if (entry.existed) {
      if (!entry.backupFile || !BACKUP_FILE_PATTERN.test(entry.backupFile)) {
        return `invalid backupFile for ${entry.relative}`;
      }
      const sourceStat = await lstatOrNull(path.join(backupPath, entry.backupFile));
      if (sourceStat === null || sourceStat.isSymbolicLink() || !sourceStat.isFile()) {
        return `missing or invalid backup file ${entry.backupFile}`;
      }
    } else if (entry.backupFile !== null) {
      return `unexpected backupFile for absent ${entry.relative}`;
    }
  }

  const seenModules = new Set<string>();
  for (const entry of journal.modules) {
    if (seenModules.has(entry.relative)) {
      return `duplicate module entry ${entry.relative}`;
    }
    seenModules.add(entry.relative);
    if (!BACKUP_MODULE_PATTERN.test(entry.backupDir)) {
      return `invalid backupDir ${entry.backupDir}`;
    }
    const resolved = await resolveSafeTarget(
      consumerRoot,
      entry.relative,
      'recovery node_modules',
    );
    if (!resolved.ok) return resolved.error;
    if (entry.backupDir.includes('/')) {
      const slotDir = entry.backupDir.slice(0, entry.backupDir.indexOf('/'));
      const slotStat = await lstatOrNull(path.join(backupPath, slotDir));
      if (slotStat !== null && (slotStat.isSymbolicLink() || !slotStat.isDirectory())) {
        return `backup slot ${slotDir} is not a directory`;
      }
    }
    const sourceStat = await lstatOrNull(path.join(backupPath, entry.backupDir));
    if (
      sourceStat !== null &&
      (sourceStat.isSymbolicLink() || !sourceStat.isDirectory())
    ) {
      return `backup entry ${entry.backupDir} is not a directory`;
    }
    if (entry.existed && sourceStat === null) {
      const targetStat = await lstatOrNull(resolved.target);
      if (
        targetStat === null ||
        targetStat.isSymbolicLink() ||
        !targetStat.isDirectory()
      ) {
        return `missing both backup ${entry.backupDir} and ${entry.relative}`;
      }
    }
  }
  return null;
}

async function inspectSingleBackup(
  consumerRoot: string,
  devkitDir: string,
  name: string,
): Promise<InspectedBackup> {
  const backupPath = path.join(devkitDir, name);
  const relative = `${DEVKIT_DIRECTORY}/${name}`;
  const unrecoverable = (
    reason: string,
    movedModuleDirs: string[] = [],
  ): InspectedBackup => ({
    kind: 'unrecoverable',
    name,
    relative,
    backupPath,
    reason,
    movedModuleDirs,
  });

  const entryStat = await lstatOrNull(backupPath);
  if (entryStat === null) return unrecoverable('backup entry vanished during inspection');
  if (entryStat.isSymbolicLink()) return unrecoverable('backup entry is a symlink');
  if (!entryStat.isDirectory()) return unrecoverable('backup entry is not a directory');

  const movedModuleDirs = await listMovedModuleDirs(backupPath);
  const journalPath = path.join(backupPath, NPM_UPDATE_BACKUP_JOURNAL_FILE);
  const journalStat = await lstatOrNull(journalPath);
  if (journalStat === null) {
    return unrecoverable(`missing ${NPM_UPDATE_BACKUP_JOURNAL_FILE}`, movedModuleDirs);
  }
  if (journalStat.isSymbolicLink() || !journalStat.isFile()) {
    return unrecoverable(
      `${NPM_UPDATE_BACKUP_JOURNAL_FILE} is not a regular file`,
      movedModuleDirs,
    );
  }

  let parsedRaw: unknown;
  try {
    const text = await readBoundedRegularFile(journalPath, RECOVERY_JOURNAL_MAX_BYTES);
    parsedRaw = JSON.parse(text);
  } catch (error) {
    return unrecoverable(
      `unreadable ${NPM_UPDATE_BACKUP_JOURNAL_FILE}: ${error instanceof Error ? error.message : String(error)}`,
      movedModuleDirs,
    );
  }

  const parsed = NpmUpdateBackupJournalSchema.safeParse(parsedRaw);
  if (!parsed.success) {
    return unrecoverable(`invalid ${NPM_UPDATE_BACKUP_JOURNAL_FILE}`, movedModuleDirs);
  }

  const validationError = await validateJournalEntries(
    consumerRoot,
    backupPath,
    parsed.data,
  );
  if (validationError !== null) return unrecoverable(validationError, movedModuleDirs);

  return { kind: 'recoverable', name, relative, backupPath, journal: parsed.data };
}

export function unrecoverableBackupError(
  consumerRoot: string,
  entry: UnrecoverableBackup,
): Error {
  const quotedRoot = shellQuote(consumerRoot);
  const quotedBackup = shellQuote(entry.backupPath);
  if (entry.movedModuleDirs.length === 1) {
    const movedDir = entry.movedModuleDirs[0];
    if (movedDir) {
      const movedPath = path.join(entry.backupPath, movedDir);
      const targetModules = path.join(consumerRoot, 'node_modules');
      const command = `rm -rf ${shellQuote(targetModules)} && mv ${shellQuote(movedPath)} ${shellQuote(targetModules)} && rm -rf ${quotedBackup}`;
      return new Error(
        `consumer-update-npm-incomplete-backup: unrecoverable leftover backup at ${entry.relative} (${entry.reason}). Recover with: ${command} (then restore package.json and bun.lock if rewritten, and re-run \`devkit consumer-update ${quotedRoot}\`).`,
      );
    }
  }
  if (entry.movedModuleDirs.length > 1) {
    return new Error(
      `consumer-update-npm-incomplete-backup: unrecoverable leftover backup at ${entry.relative} (${entry.reason}). Move each saved directory (${entry.movedModuleDirs.join(', ')}) from ${quotedBackup} back to its install root's node_modules, remove the backup with \`rm -rf ${quotedBackup}\`, restore package.json and bun.lock if rewritten, and re-run \`devkit consumer-update ${quotedRoot}\`.`,
    );
  }
  return new Error(
    `consumer-update-npm-incomplete-backup: unrecoverable leftover backup at ${entry.relative} (${entry.reason}). Inspect ${quotedBackup}, restore package.json and bun.lock if rewritten, remove the leftover entry with \`rm -rf ${quotedBackup}\`, and re-run \`devkit consumer-update ${quotedRoot}\`.`,
  );
}

export function multipleBackupsError(
  consumerRoot: string,
  devkitDir: string,
  backups: readonly string[],
): Error {
  const relatives = backups.map((name) => `${DEVKIT_DIRECTORY}/${name}`);
  const fullPaths = backups.map((name) => shellQuote(path.join(devkitDir, name)));
  return new Error(
    `consumer-update-npm-incomplete-backup: multiple leftover backups found (${relatives.join(', ')}). Inspect them, restore node_modules and original manifests/bun.lock, remove the leftover entries with \`rm -rf ${fullPaths.join(' ')}\`, and re-run \`devkit consumer-update ${shellQuote(consumerRoot)}\`.`,
  );
}

export async function inspectSingleOrThrow(
  consumerRoot: string,
  devkitDir: string,
  backups: readonly string[],
): Promise<InspectedBackup | null> {
  if (backups.length === 0) return null;
  if (backups.length > 1) throw multipleBackupsError(consumerRoot, devkitDir, backups);
  const only = backups[0];
  return only ? inspectSingleBackup(consumerRoot, devkitDir, only) : null;
}
