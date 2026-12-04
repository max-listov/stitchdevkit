import { link, rename, unlink } from 'node:fs/promises';
import { errnoCodeOf } from '../os-errno.ts';
import {
  type BatchLandCheckCandidates,
  type BatchLandCheckResult,
  type BatchLandCheckSpec,
  runBatchLandChecks,
} from './checks.ts';
import type {
  BatchLandBrokenCycle,
  BatchLandManifest,
  BatchLandObserver,
  BatchLandRefusal,
  BatchLandRefusalCode,
  BatchLandReport,
  BatchLandWarning,
} from './contract.ts';
import type { LandPreparedBatchOptions } from './land.ts';
import { touchWrittenFiles, verifyObserversWithRetouch } from './observer.ts';
import { comparePaths } from './paths.ts';
import {
  type BatchLandPreflightResult,
  reverifyTargetsBeforeCommit,
} from './preflight.ts';
import { type BatchLandBackupRecord, rollbackCommittedBatch } from './rollback.ts';
import { cleanupStagedArtifacts, stageBatchPayloads } from './staging.ts';

export interface ApplyStagedBatchInput {
  readonly realCheckout: string;
  readonly candidates: BatchLandCheckCandidates;
  readonly manifest: BatchLandManifest;
  readonly preflight: BatchLandPreflightResult;
  readonly writeOrder: readonly string[];
  readonly brokenCycles: readonly BatchLandBrokenCycle[];
  readonly warnings: readonly BatchLandWarning[];
  readonly beforeChecks: readonly BatchLandCheckResult[];
  readonly postLandChecks: readonly BatchLandCheckSpec[];
  readonly observers: readonly BatchLandObserver[];
  readonly backupScratchRoot: string | null;
  readonly options: Pick<
    LandPreparedBatchOptions,
    'retouchDelayMs' | 'maxRetouchAttempts' | 'signal' | 'onEvent'
  >;
}

function preCommitRefusedReport(
  refusals: BatchLandRefusal[],
  input: ApplyStagedBatchInput,
): BatchLandReport {
  return {
    schema: 'batch-land-report/v1',
    status: 'refused',
    mode: 'apply',
    observerStatus: 'not-configured',
    retouchedAfterMiss: false,
    landed: {
      replaced: [],
      added: [],
      removed: [],
      writeOrder: [...input.writeOrder],
    },
    brokenCycles: [...input.brokenCycles],
    warnings: [...input.warnings],
    refusals,
    touched: [],
    observations: [],
    ...(input.beforeChecks.length === 0 ? {} : { checks: [...input.beforeChecks] }),
  };
}

/**
 * Stage, re-verify, atomically commit, post-check (with third-party-safe rollback on failure),
 * monotonically touch, and observer-verify a validated batch under the checkout lock.
 */
export async function applyStagedBatch(
  input: ApplyStagedBatchInput,
): Promise<BatchLandReport> {
  const remainingReplace = new Set(input.manifest.replace.map((entry) => entry.path));
  const remainingAdd = new Set(input.manifest.add.map((entry) => entry.path));
  const remainingRemove = new Set(input.preflight.removePlans.map((plan) => plan.path));
  const replaced: string[] = [];
  const added: string[] = [];
  const removed: string[] = [];
  const committedRecords: BatchLandBackupRecord[] = [];

  const failReport = (
    code: BatchLandRefusalCode,
    failedPath: string,
    detail: string,
  ): BatchLandReport => ({
    schema: 'batch-land-report/v1',
    status: 'failed',
    mode: 'apply',
    observerStatus: 'not-configured',
    retouchedAfterMiss: false,
    landed: {
      replaced,
      added,
      removed,
      writeOrder: [...input.writeOrder],
      remaining: {
        replace: [...remainingReplace].sort(comparePaths),
        add: [...remainingAdd].sort(comparePaths),
        remove: [...remainingRemove].sort(comparePaths),
      },
    },
    brokenCycles: [...input.brokenCycles],
    warnings: [...input.warnings],
    refusals: [{ code, path: failedPath, detail }],
    touched: [],
    observations: [],
    ...(input.beforeChecks.length === 0 ? {} : { checks: [...input.beforeChecks] }),
  });

  const staging = await stageBatchPayloads(
    input.writeOrder,
    input.preflight,
    input.backupScratchRoot,
  );
  if (!staging.ok) {
    if (staging.code === 'source-hash-mismatch') {
      return preCommitRefusedReport(
        [
          {
            code: 'source-hash-mismatch',
            path: staging.failedPath,
            detail: staging.detail,
            ...(staging.expectedSha256 === undefined
              ? {}
              : { expectedSha256: staging.expectedSha256 }),
            ...(staging.actualSha256 === undefined
              ? {}
              : { actualSha256: staging.actualSha256 }),
          },
        ],
        input,
      );
    }
    return failReport('staging-failed', staging.failedPath, staging.detail);
  }

  const { stagedTemps, removeBackups, createdDirs } = staging;
  try {
    await input.options.onEvent?.({ phase: 'staged', writeOrder: input.writeOrder });

    const preCommitRefusals = await reverifyTargetsBeforeCommit(
      input.preflight.replacePlans,
      input.preflight.addPlans,
      input.preflight.removePlans,
    );
    if (preCommitRefusals.length > 0) {
      await cleanupStagedArtifacts(stagedTemps, createdDirs);
      return preCommitRefusedReport(preCommitRefusals, input);
    }

    for (const relativePath of input.writeOrder) {
      const stagedEntry = stagedTemps.get(relativePath);
      if (stagedEntry === undefined) continue;
      await input.options.onEvent?.({
        phase: 'before-commit',
        operation: stagedEntry.operation,
        path: relativePath,
      });
      try {
        if (stagedEntry.operation === 'add') {
          await link(stagedEntry.tmpPath, stagedEntry.targetPath);
          await unlink(stagedEntry.tmpPath);
          stagedTemps.delete(relativePath);
          added.push(relativePath);
          remainingAdd.delete(relativePath);
          committedRecords.push({
            operation: 'add',
            path: relativePath,
            livePath: stagedEntry.targetPath,
            landedSha256: stagedEntry.landedSha256,
          });
        } else {
          await rename(stagedEntry.tmpPath, stagedEntry.targetPath);
          stagedTemps.delete(relativePath);
          replaced.push(relativePath);
          remainingReplace.delete(relativePath);
          if (stagedEntry.backupPath !== undefined) {
            committedRecords.push({
              operation: 'replace',
              path: relativePath,
              livePath: stagedEntry.targetPath,
              backupPath: stagedEntry.backupPath,
              originalMode: stagedEntry.originalMode,
              landedSha256: stagedEntry.landedSha256,
            });
          }
        }
      } catch (error) {
        await cleanupStagedArtifacts(stagedTemps, createdDirs);
        const isEexist =
          stagedEntry.operation === 'add' && errnoCodeOf(error) === 'EEXIST';
        const detail = isEexist
          ? `add target "${relativePath}" was created concurrently before commit`
          : `failed to commit "${relativePath}": ${error instanceof Error ? error.message : String(error)}`;
        return failReport(
          isEexist ? 'target-already-exists' : 'commit-failed',
          relativePath,
          detail,
        );
      }
      await input.options.onEvent?.({
        phase: 'after-commit',
        operation: stagedEntry.operation,
        path: relativePath,
      });
    }

    for (const plan of input.preflight.removePlans) {
      await input.options.onEvent?.({
        phase: 'before-commit',
        operation: 'remove',
        path: plan.path,
      });
      try {
        await unlink(plan.livePath);
        removed.push(plan.path);
        remainingRemove.delete(plan.path);
        const backup = removeBackups.get(plan.path);
        if (backup !== undefined) {
          committedRecords.push({
            operation: 'remove',
            path: plan.path,
            livePath: plan.livePath,
            backupPath: backup.backupPath,
            originalMode: backup.originalMode,
          });
        }
      } catch (error) {
        return failReport(
          'commit-failed',
          plan.path,
          `failed to remove "${plan.path}": ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      await input.options.onEvent?.({
        phase: 'after-commit',
        operation: 'remove',
        path: plan.path,
      });
    }
  } catch (error) {
    await cleanupStagedArtifacts(stagedTemps, createdDirs);
    throw error;
  }

  const allChecks: BatchLandCheckResult[] = [...input.beforeChecks];
  if (input.postLandChecks.length > 0) {
    let postOutcome: Awaited<ReturnType<typeof runBatchLandChecks>>;
    try {
      await input.options.onEvent?.({ phase: 'before-post-checks' });
      postOutcome = await runBatchLandChecks({
        specs: input.postLandChecks,
        phase: 'post-land',
        candidates: input.candidates,
        signal: input.options.signal,
      });
    } catch (error) {
      const rollback = await rollbackCommittedBatch({
        realCheckout: input.realCheckout,
        committed: committedRecords,
        createdDirs,
      });
      await touchWrittenFiles(input.realCheckout, rollback.restored, 1);
      throw error;
    }
    allChecks.push(...postOutcome.results);
    if (!postOutcome.passed && postOutcome.failedResult !== null) {
      const rollback = await rollbackCommittedBatch({
        realCheckout: input.realCheckout,
        committed: committedRecords,
        createdDirs,
      });
      const rollbackTouched = await touchWrittenFiles(
        input.realCheckout,
        rollback.restored,
        1,
      );
      return {
        schema: 'batch-land-report/v1',
        status: 'check-failed-rolled-back',
        mode: 'apply',
        observerStatus: 'not-configured',
        retouchedAfterMiss: false,
        landed: {
          replaced,
          added,
          removed,
          writeOrder: [...input.writeOrder],
        },
        brokenCycles: [...input.brokenCycles],
        warnings: [...input.warnings],
        refusals: [
          {
            code: 'post-land-check-failed',
            path: postOutcome.failedResult.name,
            detail: postOutcome.failedResult.detail,
          },
        ],
        touched: rollbackTouched,
        observations: [],
        checks: allChecks,
        rollback,
      };
    }
  }

  const initialTouched = await touchWrittenFiles(input.realCheckout, input.writeOrder, 1);
  const verified = await verifyObserversWithRetouch({
    checkoutRoot: input.realCheckout,
    writeOrder: input.writeOrder,
    observers: input.observers,
    initialTouched,
    retouchDelayMs: input.options.retouchDelayMs,
    maxRetouchAttempts: input.options.maxRetouchAttempts,
    signal: input.options.signal,
  });

  return {
    schema: 'batch-land-report/v1',
    status: verified.observerStatus === 'failed' ? 'observer-failed' : 'ok',
    mode: 'apply',
    observerStatus: verified.observerStatus,
    retouchedAfterMiss: verified.retouchedAfterMiss,
    landed: {
      replaced,
      added,
      removed,
      writeOrder: [...input.writeOrder],
    },
    brokenCycles: [...input.brokenCycles],
    warnings: [...input.warnings],
    refusals: [],
    touched: verified.touched,
    observations: verified.observations,
    ...(allChecks.length === 0 ? {} : { checks: allChecks }),
  };
}
