import { z } from 'zod';
import {
  NODE_UPDATE_COMPILE_TIMEOUT_MS,
  NODE_UPDATE_INSTALL_TIMEOUT_MS,
} from './apply.ts';
import { NODE_UPDATE_TRANSFER_TIMEOUT_MS } from './contract.ts';
import { previousWritersBudgetMs } from './previous-writers.ts';
import { NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS } from './verification.ts';

/**
 * How long a node update may take, summed from the bounds its steps already keep.
 *
 * Every number here is derived from the step that owns it, so a step whose bound grows moves the
 * deadline with it instead of being cut short by a ceiling written beside it. The overall deadline
 * is a backstop for a step that has no bound of its own and stops answering; an operation whose
 * steps keep their bounds never reaches it.
 */

/**
 * Preflight, the revision floor, replication, materialization and the controller inspection are
 * local file work with no command to bound; they share this allowance.
 */
const NODE_UPDATE_LOCAL_STEPS_ALLOWANCE_MS = 5 * 60_000;

/**
 * The window a cancelled or timed-out operation gets to wind down its children and scratch before
 * the caller stops awaiting it. Strictly above `runFiniteCommand`'s 2 100 ms signal grace plus
 * descendant cleanup, so a cooperative step finishes cleanly.
 */
export const NODE_UPDATE_ABORT_GRACE_MS = 5_000;

/**
 * The bound of each step after the operation ended (scratch removal, the failure record, the
 * installed version and the terminal receipt): local writes that have no bound of their own.
 */
export const NODE_UPDATE_TAIL_STEP_MS = 10_000;
/** The steps after the operation, each bounded by `NODE_UPDATE_TAIL_STEP_MS`: the one list both the steps and their budget read. */
export const NodeUpdateTailStepSchema = z.enum([
  'scratch-removal',
  'failure-record',
  'installed-version',
  'terminal-receipt',
]);

export type NodeUpdateTailStep = z.infer<typeof NodeUpdateTailStepSchema>;

/**
 * The steps of a check: delivery, the local steps and one self-verification of the installed
 * generation.
 */
function checkBudgetMs(transferMs: number): number {
  return (
    transferMs +
    NODE_UPDATE_LOCAL_STEPS_ALLOWANCE_MS +
    NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS
  );
}

/**
 * The steps of an apply: those of a check (whose self-verification may find a silent resident and
 * install the same release again), the previous generation's drain, compile, install, and the
 * self-verification of what was installed.
 */
function applyBudgetMs(transferMs: number): number {
  return (
    checkBudgetMs(transferMs) +
    previousWritersBudgetMs() +
    NODE_UPDATE_COMPILE_TIMEOUT_MS +
    NODE_UPDATE_INSTALL_TIMEOUT_MS +
    NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS
  );
}

/** The overall deadline of a mode, with the transfer bound its source declares or the default. */
export function nodeUpdateDeadlineBudgetMs(
  mode: 'apply' | 'check',
  transferMs: number = NODE_UPDATE_TRANSFER_TIMEOUT_MS,
): number {
  return mode === 'apply' ? applyBudgetMs(transferMs) : checkBudgetMs(transferMs);
}
