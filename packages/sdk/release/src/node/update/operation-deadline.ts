import { NodeUpdateCancelled } from './cancellation.ts';
import {
  NODE_UPDATE_ABORT_GRACE_MS,
  nodeUpdateDeadlineBudgetMs,
} from './operation-budget.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import { NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS } from './verification.ts';

/**
 * The overall deadline of a run: the one a caller gives, or the sum of the bounds of the mode's
 * steps (`operation-budget.ts`) with the transfer bound its source declares.
 */
export function resolveNodeUpdateDeadlineMs(input: {
  mode: 'apply' | 'check';
  deadlineMs?: number;
  sourceTimeoutMs?: number;
}): number {
  if (input.deadlineMs !== undefined) return input.deadlineMs;
  return nodeUpdateDeadlineBudgetMs(input.mode, input.sourceTimeoutMs);
}

export interface NodeUpdateDeadlineContext {
  signal: AbortSignal;
  /** Extend the overall operation deadline when a declared source timeout exceeds the default. */
  extendDeadline: (totalMs: number) => void;
  /** The operation's `install` stage started or completed: the installer's own bound governs between. */
  installBoundary: (state: 'started' | 'completed') => void;
}

/**
 * Bound a node update by an overall wall-clock deadline and cooperative signal handling.
 *
 * Deadline or signal aborts the inner `signal` first, so cooperative steps unwind their children and
 * scratch; an operation that still does not settle within `abortGraceMs` is abandoned: `onAbandon`
 * disarms its scratch handlers and this call rejects, so the updater records the failure, releases
 * its lock and exits.
 *
 * Nothing abandons an operation while its `install` stage runs. The installer owns the switch and
 * its rollback and keeps its own bound; the aborted signal only asks it to cancel
 * (`cancellation.json`), which it honours before the switch and not during it, and the operation
 * waits for its answer with the node lock held. A deadline that passed meanwhile gives the work
 * after the installer `postInstallMs` and the grace; caller cancellation after `install` began
 * never abandons the operation.
 */
export async function raceNodeUpdateOperation<T>(
  input: {
    deadlineMs: number;
    abortGraceMs?: number;
    postInstallMs?: number;
    callerSignal?: AbortSignal;
    onAbandon: () => void;
  },
  run: (context: NodeUpdateDeadlineContext) => Promise<T>,
): Promise<T> {
  const started = performance.now();
  const abortGraceMs = input.abortGraceMs ?? NODE_UPDATE_ABORT_GRACE_MS;
  const postInstallMs = input.postInstallMs ?? NODE_UPDATE_SELF_VERIFICATION_BUDGET_MS;
  const controller = new AbortController();
  let settled = false;
  let deadlineError: NodeUpdateRefusal | null = null;
  let install: 'before' | 'running' | 'after' = 'before';
  let currentDeadlineMs = input.deadlineMs;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let rejectRace!: (reason: unknown) => void;

  const racePromise = new Promise<never>((_resolve, reject) => {
    rejectRace = reject;
  });

  const clearGrace = () => {
    if (graceTimer === undefined) return;
    clearTimeout(graceTimer);
    graceTimer = undefined;
  };
  const clearTimers = () => {
    if (deadlineTimer !== undefined) {
      clearTimeout(deadlineTimer);
      deadlineTimer = undefined;
    }
    clearGrace();
  };

  const abandonWith = (error: unknown) => {
    if (settled) return;
    settled = true;
    clearTimers();
    try {
      input.onAbandon();
    } finally {
      rejectRace(error);
    }
  };

  const armGrace = (error: unknown, by: 'deadline' | 'caller', delayMs: number) => {
    if (settled || graceTimer !== undefined) return;
    graceTimer = setTimeout(() => {
      graceTimer = undefined;
      if (settled || install === 'running') return;
      if (by === 'caller' && install === 'after') return;
      abandonWith(error);
    }, delayMs);
  };

  const onDeadline = () => {
    deadlineTimer = undefined;
    if (settled || deadlineError !== null) return;
    deadlineError = new NodeUpdateRefusal('operation-timeout');
    controller.abort(deadlineError);
    clearGrace();
    if (install !== 'running') armGrace(deadlineError, 'deadline', abortGraceMs);
  };

  const scheduleDeadline = (totalMs: number) => {
    if (settled || deadlineError !== null) return;
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    const remaining = Math.max(0, Math.ceil(totalMs - (performance.now() - started)));
    deadlineTimer = setTimeout(onDeadline, remaining);
  };

  const onCallerAbort = () => {
    if (settled || deadlineError !== null) return;
    const cancelled = new NodeUpdateCancelled(input.callerSignal?.reason);
    controller.abort(cancelled);
    if (install === 'before') armGrace(cancelled, 'caller', abortGraceMs);
  };

  scheduleDeadline(currentDeadlineMs);
  if (input.callerSignal?.aborted) onCallerAbort();
  else input.callerSignal?.addEventListener('abort', onCallerAbort, { once: true });

  const work = Promise.resolve().then(() =>
    run({
      signal: controller.signal,
      extendDeadline(totalMs: number) {
        if (totalMs <= currentDeadlineMs) return;
        currentDeadlineMs = totalMs;
        scheduleDeadline(currentDeadlineMs);
      },
      installBoundary(state) {
        if (settled) return;
        if (state === 'started') {
          install = 'running';
          return;
        }
        install = 'after';
        if (deadlineError === null) return;
        clearGrace();
        armGrace(deadlineError, 'deadline', postInstallMs + abortGraceMs);
      },
    }),
  );
  // tolerates: an abandoned promise rejecting after the deadline or signal grace already rejected the race.
  work.catch(() => {});

  try {
    const value = await Promise.race([work, racePromise]);
    settled = true;
    return value;
  } catch (error) {
    settled = true;
    if (deadlineError === null) throw error;
    if (error instanceof NodeUpdateRefusal && error.code === 'operation-timeout')
      throw error;
    /* An installer that answered after the deadline asked it to cancel said what it did. */
    if (install !== 'before' && !(error instanceof NodeUpdateCancelled)) throw error;
    throw new NodeUpdateRefusal('operation-timeout', { cause: error });
  } finally {
    clearTimers();
    input.callerSignal?.removeEventListener('abort', onCallerAbort);
  }
}
