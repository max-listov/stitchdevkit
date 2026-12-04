import { randomUUID } from 'node:crypto';
import { link, rename, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../canonical-json.ts';
import { mkdirExactMode } from '../exact-mode-directory.ts';
import { writeFileExactMode } from '../exact-mode-file.ts';
import { fileSha256OrNull } from '../file-sha256.ts';
import { isMissing } from '../fs-presence.ts';
import { errnoCodeOf } from '../os-errno.ts';
import type {
  BatchLandRollback,
  BatchLandRollbackFailure,
  BatchLandRollbackSkip,
} from './contract.ts';
import { comparePaths, inspectContainedPath, readRegularFileBytes } from './paths.ts';

export type BatchLandBackupRecord =
  | {
      readonly operation: 'replace';
      readonly path: string;
      readonly livePath: string;
      readonly backupPath: string;
      readonly originalMode: number;
      readonly landedSha256: string;
    }
  | {
      readonly operation: 'add';
      readonly path: string;
      readonly livePath: string;
      readonly landedSha256: string;
    }
  | {
      readonly operation: 'remove';
      readonly path: string;
      readonly livePath: string;
      readonly backupPath: string;
      readonly originalMode: number;
    };

/** Copy an existing regular file into the private `0o700` rollback scratch directory (`0o600`). */
export async function backupFileToScratch(input: {
  readonly livePath: string;
  readonly relativePath: string;
  readonly scratchRoot: string;
  readonly index: number;
}): Promise<string> {
  const bytes = await readRegularFileBytes(input.livePath);
  const backupPath = path.join(
    input.scratchRoot,
    `orig-${input.index}-${sha256Hex(input.relativePath)}`,
  );
  await writeFileExactMode(backupPath, bytes, { mode: 0o600, flag: 'wx' });
  return backupPath;
}

/**
 * Best-effort safe rollback of committed files after a `postLandChecks` failure.
 *
 * Inspects every target via `inspectContainedPath` BEFORE hashing or mutating so any file or
 * ancestor deleted, edited, created, or replaced with a symlink/non-regular entry by a third
 * party after landing is left untouched and reported in `skippedThirdParty`. Restores unchanged
 * `replace` and `remove` entries atomically with their original POSIX mode, removes unchanged
 * `add` entries, and sweeps only empty directories created during staging via bottom-up `rmdir`.
 */
export async function rollbackCommittedBatch(input: {
  readonly realCheckout: string;
  readonly committed: readonly BatchLandBackupRecord[];
  readonly createdDirs: readonly string[];
}): Promise<BatchLandRollback> {
  const restored: string[] = [];
  const removedAdded: string[] = [];
  const skippedThirdParty: BatchLandRollbackSkip[] = [];
  const failed: BatchLandRollbackFailure[] = [];

  for (const record of [...input.committed].reverse()) {
    try {
      const inspected = await inspectContainedPath(input.realCheckout, record.path);
      if (record.operation === 'replace') {
        if (inspected.status === 'absent') {
          skippedThirdParty.push({
            path: record.path,
            reason: 'file was removed by a third party after landing',
          });
          continue;
        }
        if (inspected.status !== 'present') {
          skippedThirdParty.push({
            path: record.path,
            reason: `path was modified by a third party (${inspected.detail})`,
          });
          continue;
        }
        const currentSha = await fileSha256OrNull(inspected.absolutePath);
        if (currentSha !== record.landedSha256) {
          skippedThirdParty.push({
            path: record.path,
            reason: 'file was modified by a third party after landing',
          });
          continue;
        }
        const originalBytes = await readRegularFileBytes(record.backupPath);
        const tmpPath = path.join(
          path.dirname(inspected.absolutePath),
          `.devkit-land-rollback-${process.pid}-${randomUUID()}.tmp`,
        );
        try {
          await writeFileExactMode(tmpPath, originalBytes, {
            mode: record.originalMode,
            flag: 'wx',
          });
          await rename(tmpPath, inspected.absolutePath);
        } catch (restoreError) {
          // tolerates: remove temporary rollback sibling if atomic rename fails.
          await unlink(tmpPath).catch(() => undefined);
          throw restoreError;
        }
        restored.push(record.path);
      } else if (record.operation === 'add') {
        if (inspected.status === 'absent') {
          skippedThirdParty.push({
            path: record.path,
            reason: 'added file was removed by a third party after landing',
          });
          continue;
        }
        if (inspected.status !== 'present') {
          skippedThirdParty.push({
            path: record.path,
            reason: `added path was modified by a third party (${inspected.detail})`,
          });
          continue;
        }
        const currentSha = await fileSha256OrNull(inspected.absolutePath);
        if (currentSha !== record.landedSha256) {
          skippedThirdParty.push({
            path: record.path,
            reason: 'added file was modified by a third party after landing',
          });
          continue;
        }
        await unlink(inspected.absolutePath);
        removedAdded.push(record.path);
      } else {
        if (inspected.status === 'present') {
          skippedThirdParty.push({
            path: record.path,
            reason: 'removed path was recreated by a third party after landing',
          });
          continue;
        }
        if (inspected.status !== 'absent') {
          skippedThirdParty.push({
            path: record.path,
            reason: `removed path was altered by a third party (${inspected.detail})`,
          });
          continue;
        }
        const parentDir = path.dirname(inspected.absolutePath);
        await mkdirExactMode(parentDir, { recursive: true, mode: 0o755 });
        const originalBytes = await readRegularFileBytes(record.backupPath);
        const tmpPath = path.join(
          parentDir,
          `.devkit-land-rollback-${process.pid}-${randomUUID()}.tmp`,
        );
        try {
          await writeFileExactMode(tmpPath, originalBytes, {
            mode: record.originalMode,
            flag: 'wx',
          });
          await link(tmpPath, inspected.absolutePath);
          await unlink(tmpPath);
          restored.push(record.path);
        } catch (restoreError) {
          // tolerates: remove temporary rollback sibling if restore link fails.
          await unlink(tmpPath).catch(() => undefined);
          if (errnoCodeOf(restoreError) === 'EEXIST') {
            skippedThirdParty.push({
              path: record.path,
              reason:
                'removed path was concurrently recreated by a third party during rollback',
            });
            continue;
          }
          throw restoreError;
        }
      }
    } catch (error) {
      failed.push({
        path: record.path,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }

  for (const dir of [...input.createdDirs].reverse()) {
    try {
      await rmdir(dir);
    } catch (error) {
      // tolerates: rollback removes only empty directories created during staging; missing or populated ones stay untouched.
      if (!isMissing(error) && errnoCodeOf(error) !== 'ENOTEMPTY') {
        failed.push({
          path: dir,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  restored.sort(comparePaths);
  removedAdded.sort(comparePaths);
  skippedThirdParty.sort((a, b) => comparePaths(a.path, b.path));
  failed.sort((a, b) => comparePaths(a.path, b.path));

  return {
    restored,
    removedAdded,
    skippedThirdParty,
    failed,
    complete: skippedThirdParty.length === 0 && failed.length === 0,
  };
}
