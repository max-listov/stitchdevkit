import path from 'node:path';
import { sleepAbortable } from '../../../../src/abortable-sleep.ts';
import { CommandBoundError } from '../../../../src/index.ts';
import { describeRunWorkloadFailure } from '../../run/workload/errors.ts';
import { causeTree } from '../../terminal/cause-tree.ts';
import type { NodeSurfaceApply } from './apply.ts';
import { NodeUpdateCancelled } from './cancellation.ts';
import { recordNodeUpdateFailure } from './failure-records.ts';
import { NodeUpdateInstallFailed } from './install-terminal.ts';
import {
  formatNodeLoad,
  isNodeUnderLoad,
  type NodeLoadSnapshot,
  sampleNodeLoad,
} from './load-budget.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import { NODE_UPDATE_INTERVAL_SECONDS } from './scheduler-policy.ts';

export const NODE_UPDATE_LOAD_RETRY_MAX_ATTEMPTS = 3;
export const NODE_UPDATE_LOAD_RETRY_BASE_DELAY_MS = 15_000;
export const NODE_UPDATE_LOAD_RETRY_WINDOW_MS = NODE_UPDATE_INTERVAL_SECONDS * 1_000;

export interface NodeUpdateLoadRetryOptions {
  readonly maxAttempts?: number;
  readonly windowMs?: number;
  readonly baseDelayMs?: number;
  readonly sampleLoad?: () => NodeLoadSnapshot;
  readonly now?: () => number;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface NodeUpdateLoadRetryFailureNotice {
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly load: NodeLoadSnapshot;
  readonly willRetry: boolean;
  readonly delayMs: number | null;
  readonly stopReason?: 'aborted' | 'attempts-exhausted' | 'window-exhausted';
  readonly error: unknown;
}

export interface NodeUpdateLoadRetryResult {
  readonly applied: { ok: boolean; detail: string };
  readonly attempts: number;
  readonly recoveredFromLoad: NodeLoadSnapshot | null;
}

/**
 * True only for transient timeout-class failures during candidate installation where the
 * installer already rolled back cleanly. Deterministic refusals (ENOSPC, codesign identity,
 * verification mismatch, cancellation) never retry.
 */
export function isLoadRetryableInstallFailure(error: unknown): boolean {
  if (error instanceof NodeUpdateCancelled) return false;
  if (error instanceof NodeUpdateInstallFailed) {
    const qualifier = error.qualifier;
    if (qualifier === 'timeout' || qualifier === 'resident-reader-not-ready') return true;
    if (qualifier?.endsWith('-timeout')) return true;
    return false;
  }
  if (error instanceof CommandBoundError && error.code === 'timeout') return true;
  if (error instanceof NodeUpdateRefusal && error.code === 'candidate-package-failed') {
    for (const cause of causeTree(error)) {
      if (cause instanceof CommandBoundError && cause.code === 'timeout') return true;
    }
  }
  return false;
}

function enrichLoadTimeoutError(
  error: unknown,
  load: NodeLoadSnapshot,
  attempts: number,
): NodeUpdateInstallFailed {
  const selfVerification =
    error instanceof NodeUpdateInstallFailed ? error.selfVerification : 'not-run';
  const summary = `node-load: candidate install timed out after ${attempts} attempt(s) under ${formatNodeLoad(load)}`;
  return new NodeUpdateInstallFailed(
    selfVerification,
    new Error(summary, { cause: error }),
    'timeout-under-load',
  );
}

/** Formats a single-line recovery suffix when installation succeeded after a load-timeout retry. */
export function formatLoadRecoveredDetail(
  detail: string,
  result: Pick<NodeUpdateLoadRetryResult, 'attempts' | 'recoveredFromLoad'>,
): string {
  if (result.recoveredFromLoad === null) return detail;
  return `${detail} (succeeded on attempt ${result.attempts} after node-load timeout: ${formatNodeLoad(result.recoveredFromLoad)})`;
}

function describeLoadRetryStopReason(
  stopReason: NodeUpdateLoadRetryFailureNotice['stopReason'],
): string {
  switch (stopReason) {
    case 'aborted':
      return 'aborted by caller';
    case 'attempts-exhausted':
      return 'retry attempts exhausted';
    case 'window-exhausted':
    case undefined:
      return 'no retry window remaining';
  }
}

/** Logs a load-timeout retry notice and files an intermediate failure record before retrying. */
export async function recordLoadRetryAttemptFailure(input: {
  notice: NodeUpdateLoadRetryFailureNotice;
  stateRoot: string;
  operationId: string;
  fromVersion: string | null;
  targetVersion: string;
  recordFailure?: typeof recordNodeUpdateFailure;
  onError?: (error: unknown) => void;
}): Promise<void> {
  const { notice } = input;
  const action = notice.willRetry
    ? `retrying in ${Math.round((notice.delayMs ?? 0) / 1_000)}s within timer window`
    : describeLoadRetryStopReason(notice.stopReason);
  const summary = `node-load: install attempt ${notice.attempt}/${notice.maxAttempts} timed out under ${formatNodeLoad(notice.load)}; ${action}`;
  input.onError?.(new Error(summary, { cause: notice.error }));
  if (!notice.willRetry) return;
  const record = input.recordFailure ?? recordNodeUpdateFailure;
  await record(input.stateRoot, {
    at: new Date(),
    stage: 'install',
    operationId: input.operationId,
    fromVersion: input.fromVersion,
    targetVersion: input.targetVersion,
    load: notice.load,
    cause: `${summary}\n${describeRunWorkloadFailure(notice.error)}`,
  }).catch((diagnosticError: unknown) => input.onError?.(diagnosticError));
}

/**
 * Runs candidate installation and retries within a single timer window when a timeout occurs
 * under high node load. Each retry uses a fresh attempt scratch subdirectory so no prior
 * cancellation marker leaks across attempts, and re-runs `beforeSwitch` to respect new holds.
 */
export async function applyCandidateWithLoadRetry(input: {
  apply: NodeSurfaceApply;
  applyInput: Omit<Parameters<NodeSurfaceApply>[0], 'scratchRoot'>;
  scratchRoot: string;
  beforeSwitch: () => Promise<void>;
  options?: NodeUpdateLoadRetryOptions;
  onAttemptFailure?: (notice: NodeUpdateLoadRetryFailureNotice) => Promise<void> | void;
}): Promise<NodeUpdateLoadRetryResult> {
  const maxAttempts = Math.max(
    1,
    input.options?.maxAttempts ?? NODE_UPDATE_LOAD_RETRY_MAX_ATTEMPTS,
  );
  const windowMs = Math.max(
    0,
    input.options?.windowMs ?? NODE_UPDATE_LOAD_RETRY_WINDOW_MS,
  );
  const baseDelayMs = Math.max(
    0,
    input.options?.baseDelayMs ?? NODE_UPDATE_LOAD_RETRY_BASE_DELAY_MS,
  );
  const sampleLoad = input.options?.sampleLoad ?? sampleNodeLoad;
  const now = input.options?.now ?? (() => performance.now());
  const sleep = input.options?.sleep ?? sleepAbortable;
  const signal = input.applyInput.signal;
  const started = now();
  let lastLoad: NodeLoadSnapshot | null = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const attemptScratchRoot =
      attempt === 1
        ? input.scratchRoot
        : path.join(input.scratchRoot, `retry-${attempt}`);
    try {
      const applied = await input.apply({
        ...input.applyInput,
        scratchRoot: attemptScratchRoot,
      });
      return {
        applied,
        attempts: attempt,
        recoveredFromLoad: attempt > 1 ? lastLoad : null,
      };
    } catch (error) {
      if (!isLoadRetryableInstallFailure(error)) throw error;
      const load = sampleLoad();
      if (!isNodeUnderLoad(load)) throw error;
      lastLoad = load;
      const delayMs = baseDelayMs * attempt;
      const elapsedMs = now() - started;
      const stopReason: NodeUpdateLoadRetryFailureNotice['stopReason'] = signal?.aborted
        ? 'aborted'
        : attempt >= maxAttempts
          ? 'attempts-exhausted'
          : elapsedMs + delayMs >= windowMs
            ? 'window-exhausted'
            : undefined;
      const willRetry = stopReason === undefined;
      await input.onAttemptFailure?.({
        attempt,
        maxAttempts,
        load,
        willRetry,
        delayMs: willRetry ? delayMs : null,
        ...(stopReason === undefined ? {} : { stopReason }),
        error,
      });
      if (signal?.aborted) {
        signal.throwIfAborted();
      }
      if (!willRetry) {
        throw enrichLoadTimeoutError(error, load, attempt);
      }
      await sleep(delayMs, signal);
      signal?.throwIfAborted();
      await input.beforeSwitch();
    }
  }
  throw new Error('node-update-load-retry-exhausted');
}
