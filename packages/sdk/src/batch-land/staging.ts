import { randomUUID } from 'node:crypto';
import { rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { sha256Hex } from '../canonical-json.ts';
import { mkdirExactMode } from '../exact-mode-directory.ts';
import { writeFileExactMode } from '../exact-mode-file.ts';
import { isMissing } from '../fs-presence.ts';
import { errnoCodeOf } from '../os-errno.ts';
import { readRegularFileBytes } from './paths.ts';
import type { BatchLandPreflightResult } from './preflight.ts';
import { backupFileToScratch } from './rollback.ts';

export interface StagedTempFile {
  readonly operation: 'replace' | 'add';
  readonly tmpPath: string;
  readonly targetPath: string;
  readonly landedSha256: string;
  readonly originalMode: number;
  readonly backupPath?: string;
}

export interface RemoveBackupEntry {
  readonly backupPath: string;
  readonly originalMode: number;
}

export type StageBatchPayloadsResult =
  | {
      readonly ok: true;
      readonly stagedTemps: Map<string, StagedTempFile>;
      readonly removeBackups: Map<string, RemoveBackupEntry>;
      readonly createdDirs: string[];
    }
  | {
      readonly ok: false;
      readonly code: 'staging-failed' | 'source-hash-mismatch';
      readonly failedPath: string;
      readonly detail: string;
      readonly expectedSha256?: string;
      readonly actualSha256?: string;
    };

function recordCreatedDirectoryChain(
  parentDir: string,
  topCreated: string,
  createdDirs: string[],
  createdDirSet: Set<string>,
): void {
  const chain: string[] = [];
  let cursor = path.resolve(parentDir);
  const stop = path.resolve(topCreated);
  for (;;) {
    chain.push(cursor);
    if (cursor === stop) break;
    const next = path.dirname(cursor);
    if (next === cursor) break;
    cursor = next;
  }
  for (const dir of chain.reverse()) {
    if (!createdDirSet.has(dir)) {
      createdDirSet.add(dir);
      createdDirs.push(dir);
    }
  }
}

/** Remove all uncommitted sibling temporary files and any newly created empty parent directories. */
export async function cleanupStagedArtifacts(
  stagedTemps: ReadonlyMap<string, StagedTempFile>,
  createdDirs: readonly string[],
): Promise<void> {
  for (const staged of stagedTemps.values()) {
    try {
      await unlink(staged.tmpPath);
    } catch (error) {
      if (!isMissing(error)) throw error;
    }
  }
  for (const dir of [...createdDirs].reverse()) {
    try {
      await rmdir(dir);
    } catch (error) {
      // tolerates: cleanup only removes empty directories created during staging; absent or populated ones stay untouched.
      if (!isMissing(error) && errnoCodeOf(error) !== 'ENOTEMPTY') throw error;
    }
  }
}

/**
 * Materialize sibling temporary files for every `replace`/`add` entry and copy pre-commit
 * backups into the private `0o700` scratch directory when post-land rollback is enabled.
 */
export async function stageBatchPayloads(
  writeOrder: readonly string[],
  preflight: BatchLandPreflightResult,
  backupScratchRoot: string | null,
): Promise<StageBatchPayloadsResult> {
  const createdDirs: string[] = [];
  const createdDirSet = new Set<string>();
  const stagedTemps = new Map<string, StagedTempFile>();
  const removeBackups = new Map<string, RemoveBackupEntry>();
  let backupIndex = 0;

  for (const relativePath of writeOrder) {
    const replacePlan = preflight.replacePlans.get(relativePath);
    const addPlan = preflight.addPlans.get(relativePath);
    const operation: 'replace' | 'add' = replacePlan !== undefined ? 'replace' : 'add';
    const targetPath = replacePlan?.livePath ?? addPlan?.livePath;
    const sourcePath = replacePlan?.stagedPath ?? addPlan?.stagedPath;
    const targetMode = replacePlan?.targetMode ?? addPlan?.targetMode;
    const expectedSourceSha256 =
      replacePlan?.expectedSourceSha256 ?? addPlan?.expectedSourceSha256;
    if (targetPath === undefined || sourcePath === undefined || targetMode === undefined)
      continue;

    try {
      const payload = await readRegularFileBytes(sourcePath);
      const landedSha256 = sha256Hex(payload);
      if (expectedSourceSha256 !== undefined && landedSha256 !== expectedSourceSha256) {
        await cleanupStagedArtifacts(stagedTemps, createdDirs);
        return {
          ok: false,
          code: 'source-hash-mismatch',
          failedPath: relativePath,
          detail: `staged file "${relativePath}" changed between preflight and staging`,
          expectedSha256: expectedSourceSha256,
          actualSha256: landedSha256,
        };
      }
      let backupPath: string | undefined;
      if (backupScratchRoot !== null && replacePlan !== undefined) {
        backupPath = await backupFileToScratch({
          livePath: replacePlan.livePath,
          relativePath,
          scratchRoot: backupScratchRoot,
          index: backupIndex,
        });
        backupIndex += 1;
      }
      const parentDir = path.dirname(targetPath);
      const topCreated = await mkdirExactMode(parentDir, {
        recursive: true,
        mode: 0o755,
      });
      if (topCreated !== undefined)
        recordCreatedDirectoryChain(parentDir, topCreated, createdDirs, createdDirSet);
      const tmpPath = path.join(
        parentDir,
        `.devkit-land-${process.pid}-${randomUUID()}.tmp`,
      );
      await writeFileExactMode(tmpPath, payload, { mode: targetMode, flag: 'wx' });
      stagedTemps.set(relativePath, {
        operation,
        tmpPath,
        targetPath,
        landedSha256,
        originalMode: targetMode,
        ...(backupPath === undefined ? {} : { backupPath }),
      });
    } catch (error) {
      await cleanupStagedArtifacts(stagedTemps, createdDirs);
      return {
        ok: false,
        code: 'staging-failed',
        failedPath: relativePath,
        detail: `failed to stage "${relativePath}": ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  if (backupScratchRoot !== null) {
    for (const plan of preflight.removePlans) {
      try {
        const backupPath = await backupFileToScratch({
          livePath: plan.livePath,
          relativePath: plan.path,
          scratchRoot: backupScratchRoot,
          index: backupIndex,
        });
        backupIndex += 1;
        removeBackups.set(plan.path, {
          backupPath,
          originalMode: plan.liveStat.mode & 0o777,
        });
      } catch (error) {
        await cleanupStagedArtifacts(stagedTemps, createdDirs);
        return {
          ok: false,
          code: 'staging-failed',
          failedPath: plan.path,
          detail: `failed to back up remove target "${plan.path}": ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    }
  }

  return { ok: true, stagedTemps, removeBackups, createdDirs };
}
