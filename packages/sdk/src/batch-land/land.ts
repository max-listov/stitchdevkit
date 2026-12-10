import path from 'node:path';
import { readTextOrNull } from '../fs-presence.ts';
import { withRunScratch } from '../run-scratch.ts';
import {
  type BatchLandCheckCandidates,
  type BatchLandCheckResult,
  type BatchLandCheckSpec,
  runBatchLandChecks,
} from './checks.ts';
import { applyStagedBatch } from './commit.ts';
import type {
  BatchLandBrokenCycle,
  BatchLandManifest,
  BatchLandMode,
  BatchLandObserver,
  BatchLandRefusal,
  BatchLandReport,
  BatchLandWarning,
} from './contract.ts';
import {
  type AcquiredBatchLandLock,
  acquireBatchLandLock,
  type BatchLandLockHolder,
  type BatchLandLockOptions,
} from './lock.ts';
import { orderBatchWritePaths } from './order.ts';
import { comparePaths, resolveDirectoryRoot, rootsOverlap } from './paths.ts';
import { preflightBatch, validateLandOptions } from './preflight.ts';
import { collectStandRestartWarnings } from './stand-contract.ts';
import { resolveCheckoutStandRestarts } from './stand-loader.ts';

export type BatchLandEvent =
  | { readonly phase: 'staged'; readonly writeOrder: readonly string[] }
  | {
      readonly phase: 'before-commit';
      readonly operation: 'replace' | 'add' | 'remove';
      readonly path: string;
    }
  | {
      readonly phase: 'after-commit';
      readonly operation: 'replace' | 'add' | 'remove';
      readonly path: string;
    }
  | { readonly phase: 'before-post-checks' };

export interface LandPreparedBatchOptions {
  readonly checkoutRoot: string;
  readonly stagedRoot: string;
  readonly manifest: BatchLandManifest;
  readonly check?: boolean;
  readonly observers?: readonly BatchLandObserver[];
  readonly formatCheck?: BatchLandCheckSpec;
  readonly beforeWriteChecks?: readonly BatchLandCheckSpec[];
  readonly postLandChecks?: readonly BatchLandCheckSpec[];
  readonly warnPathPrefixes?: readonly string[];
  readonly lock?: BatchLandLockOptions;
  readonly retouchDelayMs?: number;
  readonly maxRetouchAttempts?: number;
  readonly signal?: AbortSignal;
  readonly onEvent?: (event: BatchLandEvent) => void | Promise<void>;
}

function buildRefusedReport(
  mode: BatchLandMode,
  refusals: BatchLandRefusal[],
  extra?: {
    readonly status?: 'refused' | 'locked' | 'format-refused';
    readonly writeOrder?: readonly string[];
    readonly brokenCycles?: readonly BatchLandBrokenCycle[];
    readonly warnings?: readonly BatchLandWarning[];
    readonly checks?: readonly BatchLandCheckResult[];
    readonly lockHolder?: BatchLandLockHolder | null;
  },
): BatchLandReport {
  return {
    schema: 'batch-land-report/v1',
    status: extra?.status ?? 'refused',
    mode,
    observerStatus: 'not-configured',
    retouchedAfterMiss: false,
    landed: {
      replaced: [],
      added: [],
      removed: [],
      writeOrder: [...(extra?.writeOrder ?? [])],
    },
    brokenCycles: [...(extra?.brokenCycles ?? [])],
    warnings: [...(extra?.warnings ?? [])],
    refusals,
    touched: [],
    observations: [],
    ...(extra?.checks === undefined || extra.checks.length === 0
      ? {}
      : { checks: [...extra.checks] }),
    ...(extra?.lockHolder === undefined ? {} : { lockHolder: extra.lockHolder }),
  };
}

function collectSensitivePrefixWarnings(
  allBatchPaths: readonly string[],
  prefixes: readonly string[],
  coveredPaths: ReadonlySet<string>,
): BatchLandWarning[] {
  if (prefixes.length === 0) return [];
  const warnings: BatchLandWarning[] = [];
  for (const relativePath of [...allBatchPaths].sort(comparePaths)) {
    if (coveredPaths.has(relativePath)) continue;
    for (const prefix of prefixes) {
      if (relativePath === prefix || relativePath.startsWith(`${prefix}/`)) {
        warnings.push({
          code: 'sensitive-path-prefix',
          path: relativePath,
          detail: `path "${relativePath}" falls under sensitive prefix "${prefix}"`,
        });
        break;
      }
    }
  }
  return warnings;
}

/**
 * Validate, lock, order, check, stage, atomically commit, post-check (with safe rollback on
 * failure), monotonically touch and verify a prepared file batch.
 *
 * Phase order for `apply`:
 * `lock -> preflight -> warnPathPrefixes -> beforeWriteChecks/formatCheck -> stage + 0o700 backup ->
 * pre-commit lstat -> commit -> postLandChecks (safe rollback + monotonic utimes on failure) ->
 * monotonic utimes -> observers (retouch; observer-failed never rolls back) -> unlock`.
 * Read-only `check: true` skips the exclusive lock and never writes to the checkout.
 */
export async function landPreparedBatch(
  options: LandPreparedBatchOptions,
): Promise<BatchLandReport> {
  const mode: BatchLandMode = options.check === true ? 'check' : 'apply';
  const validated = validateLandOptions(options);
  if (!validated.ok) return buildRefusedReport(mode, validated.refusals);

  const checkout = await resolveDirectoryRoot(options.checkoutRoot, 'checkoutRoot');
  const staged = await resolveDirectoryRoot(options.stagedRoot, 'stagedRoot');
  const rootRefusals: BatchLandRefusal[] = [];
  if (!checkout.ok)
    rootRefusals.push({
      code: 'root-unavailable',
      path: options.checkoutRoot || '<checkoutRoot>',
      detail: checkout.detail,
    });
  if (!staged.ok)
    rootRefusals.push({
      code: 'root-unavailable',
      path: options.stagedRoot || '<stagedRoot>',
      detail: staged.detail,
    });
  if (rootRefusals.length > 0 || !checkout.ok || !staged.ok)
    return buildRefusedReport(mode, rootRefusals);
  if (rootsOverlap(checkout.realPath, staged.realPath))
    return buildRefusedReport(mode, [
      {
        code: 'overlapping-roots',
        path: staged.realPath,
        detail: `checkoutRoot (${checkout.realPath}) and stagedRoot (${staged.realPath}) must not overlap`,
      },
    ]);

  let heldLock: AcquiredBatchLandLock | null = null;
  if (mode === 'apply') {
    const acquired = await acquireBatchLandLock({
      realCheckoutRoot: checkout.realPath,
      options: options.lock,
      signal: options.signal,
    });
    if (!acquired.ok) {
      return buildRefusedReport(
        'apply',
        [{ code: acquired.code, path: checkout.realPath, detail: acquired.detail }],
        {
          status: acquired.code === 'locked' ? 'locked' : 'refused',
          lockHolder: acquired.holder,
        },
      );
    }
    heldLock = acquired;
  }

  try {
    const preflight = await preflightBatch(
      checkout.realPath,
      staged.realPath,
      validated.manifest,
    );
    if (preflight.refusals.length > 0)
      return buildRefusedReport(mode, preflight.refusals);

    const writePaths = [
      ...validated.manifest.replace.map((entry) => entry.path),
      ...validated.manifest.add.map((entry) => entry.path),
    ];
    const removePaths = preflight.removePlans.map((plan) => plan.path);
    const ordering = await orderBatchWritePaths({
      paths: writePaths,
      checkoutRoot: checkout.realPath,
      readSource: (relativePath) =>
        readTextOrNull(path.join(staged.realPath, ...relativePath.split('/'))),
    });

    const allBatchPaths = [...writePaths, ...removePaths];
    const standResolution = await resolveCheckoutStandRestarts({
      realCheckout: checkout.realPath,
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (!standResolution.ok) {
      return buildRefusedReport(mode, standResolution.refusals, {
        writeOrder: ordering.writeOrder,
        brokenCycles: ordering.brokenCycles,
        warnings: ordering.warnings,
      });
    }
    const standWarnings = collectStandRestartWarnings(
      allBatchPaths,
      standResolution.stands,
    );

    const warnings: BatchLandWarning[] = [
      ...ordering.warnings,
      ...standWarnings.warnings,
      ...collectSensitivePrefixWarnings(
        allBatchPaths,
        validated.warnPathPrefixes,
        standWarnings.coveredPaths,
      ),
    ];

    const candidates: BatchLandCheckCandidates = {
      realCheckout: checkout.realPath,
      realStaged: staged.realPath,
      writePaths: ordering.writeOrder,
      removePaths,
    };

    const beforeChecks: BatchLandCheckResult[] = [];
    if (validated.beforeWriteChecks.length > 0) {
      const beforeOutcome = await runBatchLandChecks({
        specs: validated.beforeWriteChecks,
        phase: 'before-write',
        candidates,
        signal: options.signal,
      });
      beforeChecks.push(...beforeOutcome.results);
      if (!beforeOutcome.passed && beforeOutcome.failedResult !== null) {
        return buildRefusedReport(
          mode,
          [
            {
              code: 'format-check-failed',
              path: beforeOutcome.failedResult.name,
              detail: beforeOutcome.failedResult.detail,
            },
          ],
          {
            status: 'format-refused',
            writeOrder: ordering.writeOrder,
            brokenCycles: ordering.brokenCycles,
            warnings,
            checks: beforeChecks,
          },
        );
      }
    }

    if (mode === 'check') {
      return {
        schema: 'batch-land-report/v1',
        status: 'checked',
        mode: 'check',
        observerStatus: 'not-configured',
        retouchedAfterMiss: false,
        landed: {
          replaced: [],
          added: [],
          removed: [],
          writeOrder: [...ordering.writeOrder],
        },
        brokenCycles: [...ordering.brokenCycles],
        warnings,
        refusals: [],
        touched: [],
        observations: [],
        ...(beforeChecks.length === 0 ? {} : { checks: beforeChecks }),
      };
    }

    if (validated.postLandChecks.length > 0) {
      return await withRunScratch(
        {
          prefix: 'batch-land-backup',
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        },
        async (scratch) =>
          await applyStagedBatch({
            realCheckout: checkout.realPath,
            candidates,
            manifest: validated.manifest,
            preflight,
            writeOrder: ordering.writeOrder,
            brokenCycles: ordering.brokenCycles,
            warnings,
            beforeChecks,
            postLandChecks: validated.postLandChecks,
            observers: validated.observers,
            backupScratchRoot: scratch.root,
            options,
          }),
      );
    }

    return await applyStagedBatch({
      realCheckout: checkout.realPath,
      candidates,
      manifest: validated.manifest,
      preflight,
      writeOrder: ordering.writeOrder,
      brokenCycles: ordering.brokenCycles,
      warnings,
      beforeChecks,
      postLandChecks: [],
      observers: validated.observers,
      backupScratchRoot: null,
      options,
    });
  } finally {
    await heldLock?.release();
  }
}
