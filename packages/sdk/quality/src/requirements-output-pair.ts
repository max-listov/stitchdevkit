import { randomUUID } from 'node:crypto';
import { type FileHandle, open, rename, rm } from 'node:fs/promises';
import { writeFileExactMode } from '../../src/exact-mode-file.ts';
import { isMissing } from '../../src/fs-presence.ts';

interface FileSnapshot {
  readonly bytes: Buffer;
  readonly mode: number;
}

async function snapshotExistingFile(file: string): Promise<FileSnapshot | null> {
  let handle: FileHandle;
  try {
    handle = await open(file, 'r');
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
  try {
    const info = await handle.stat();
    if (info.isDirectory()) throw new Error(`${file} is a directory`);
    const bytes = await handle.readFile();
    return { bytes, mode: info.mode & 0o777 };
  } finally {
    await handle.close();
  }
}

async function restoreFile(
  file: string,
  snapshot: FileSnapshot | null,
  renameFile: (from: string, to: string) => Promise<void>,
): Promise<void> {
  if (snapshot === null) {
    await rm(file, { force: true });
    return;
  }
  const restoreTmp = `${file}.${process.pid}.${randomUUID()}.restore.tmp`;
  let renamed = false;
  try {
    await writeFileExactMode(restoreTmp, snapshot.bytes, {
      mode: snapshot.mode,
      flag: 'wx',
    });
    await renameFile(restoreTmp, file);
    renamed = true;
  } finally {
    if (!renamed) {
      // tolerates: restore temp file was already renamed or never created.
      await rm(restoreTmp, { force: true }).catch(() => undefined);
    }
  }
}

/**
 * Stages both `requirements-index` JSON outputs to unique sibling temp files with exact modes
 * and renames them into place, restoring the previous `indexPath` bytes and mode (or removing
 * a newly created `indexPath`) if publishing `pagesPath` fails.
 */
export async function writeRequirementsOutputs(input: {
  indexPath: string;
  pagesPath: string;
  indexLabel: string;
  pagesLabel: string;
  indexPayload: string;
  pagesPayload: string;
  pagesMode: number;
  renameFile?: (from: string, to: string) => Promise<void>;
}): Promise<void> {
  const { indexPath, pagesPath, indexLabel, pagesLabel, indexPayload, pagesPayload } =
    input;
  const renameFile = input.renameFile ?? rename;
  const previousIndex = await snapshotExistingFile(indexPath);
  const indexMode = previousIndex === null ? 0o644 : previousIndex.mode;
  const indexTmp = `${indexPath}.${process.pid}.${randomUUID()}.tmp`;
  const pagesTmp = `${pagesPath}.${process.pid}.${randomUUID()}.tmp`;
  let indexRenamed = false;
  let pagesRenamed = false;
  try {
    await writeFileExactMode(indexTmp, indexPayload, { mode: indexMode, flag: 'wx' });
    await writeFileExactMode(pagesTmp, pagesPayload, {
      mode: input.pagesMode,
      flag: 'wx',
    });
    await renameFile(indexTmp, indexPath);
    indexRenamed = true;
    try {
      await renameFile(pagesTmp, pagesPath);
      pagesRenamed = true;
    } catch (renameError) {
      try {
        await restoreFile(indexPath, previousIndex, renameFile);
      } catch (rollbackError) {
        throw new AggregateError(
          [renameError, rollbackError],
          `failed to publish ${pagesLabel} and failed to restore ${indexLabel}`,
          { cause: renameError },
        );
      }
      throw renameError;
    }
  } finally {
    if (!indexRenamed) {
      // tolerates: staged index temp file was already renamed or never created.
      await rm(indexTmp, { force: true }).catch(() => undefined);
    }
    if (!pagesRenamed) {
      // tolerates: staged pages temp file was already renamed or never created.
      await rm(pagesTmp, { force: true }).catch(() => undefined);
    }
  }
}
