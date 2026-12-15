import {
  type ManagedBootProbe,
  normalizeManagedBootProbe,
} from '../contract/boot-probe.ts';
import type { ManagedApplicationRuntimePassport } from '../contract/managed-application-runtime.ts';
import { evaluateApplicationReadiness } from '../managed-application/managed-application-readiness.ts';
import type { HostAppsDriver } from './driver-contract.ts';
import type { HostAppsReadOptions, HostAppsSleep } from './read-options.ts';
import { stateOf } from './row-projection.ts';

/**
 * What binds an application-state readiness answer to one exact release.
 *
 * `requireFreshState` separates the two questions that look alike: after we
 * start or restart a unit, readiness must be published by the process we just
 * started; when we merely confirm a binding that was already running, demanding
 * a new publication would fail a healthy application for saying nothing new.
 */
export interface ApplicationStateReadinessContext {
  runtimeRoot: string;
  passport: ManagedApplicationRuntimePassport;
  requireFreshState: boolean;
  /**
   * Taken *before* the process is touched.
   *
   * The wait begins only after `restart` or `start` has returned, so a mark
   * taken inside it would reject the evidence of an application quick enough to
   * publish its state in that gap as too old. The faster the application, the
   * likelier the false timeout, which is exactly backwards.
   */
  markedAt?: string;
  /**
   * How old an already-running unit's state may be and still mean anything.
   *
   * Reconcile does not restart what is already running, so nothing obliges a
   * fresh publication — and without a bound, a snapshot from the same release
   * read as ready forever.
   */
  maxStateAgeMs?: number;
}

/**
 * Context for evaluating a boot probe against the running unit and, when
 * declared, its sealed managed-application passport.
 */
export interface HostAppsReadinessContext {
  /** Systemd unit observed for process-liveness probes and legacy manifests without a state exporter. */
  unit?: string;
  /** Sealed passport binding when the target matches the application's primary runtime target. */
  applicationState?: ApplicationStateReadinessContext;
}

/**
 * How old a running unit's published state may be and still mean anything.
 *
 * Long enough that an idle application publishing on its own schedule is not
 * called stale, short enough that a snapshot from a process that died hours ago
 * stops counting as proof it is serving.
 */
export const DEFAULT_MAX_STATE_AGE_MS = 15 * 60 * 1_000;

/** One HTTP probe attempt is bounded here so a hung answer cannot consume the whole wait. */
const PROBE_ATTEMPT_MAX_MS = 1_000;
const READINESS_POLL_MS = 100;

/**
 * The ways a readiness wait can end, one evaluator for activation, restart and
 * reconcile. They are separate because "the evidence is damaged" and "the wait
 * ran out" call for different actions.
 */
type ReadinessOutcome =
  | 'ready'
  | 'readiness-timeout'
  | 'probe-failed'
  | 'state-unreadable'
  | 'state-stale'
  | 'state-identity-mismatch'
  | 'state-unhealthy';

/** How a readiness wait ended, and the failure a `probe-failed` outcome stands for. */
export interface ReadinessVerdict {
  outcome: ReadinessOutcome;
  cause?: unknown;
}

/** The wait that decides whether a started unit is ready: HTTP, published application state, or unit process liveness. */
export function createHostAppsReadiness(config: {
  driver: HostAppsDriver;
  now: () => Date;
  nowMs: () => number;
  sleep: HostAppsSleep;
}) {
  const { driver, now, nowMs, sleep } = config;

  /**
   * Ask the canonical application state whether this exact release is ready.
   *
   * The reader already refuses a symlinked, oversized, out-of-tree, malformed
   * or identity-drifted file, so a snapshot left by a previous release cannot
   * satisfy the current activation. What is added here is liveness: readiness
   * is a claim about the process running now, so a snapshot published before we
   * started waiting proves nothing about the process we just started.
   */
  async function applicationStateReadiness(
    context: ApplicationStateReadinessContext,
    notBefore: string | null,
  ): Promise<{ ready: boolean; terminal: ReadinessOutcome | null }> {
    /*
     * The same function the release path and reconcile call. It lives in its own
     * module because a function living inside one caller is a function the other
     * callers can only copy — and a copied verdict drifts.
     */
    const outcome = await evaluateApplicationReadiness({
      runtimeRoot: context.runtimeRoot,
      passport: context.passport,
      notBefore,
      ...(context.maxStateAgeMs === undefined
        ? {}
        : { maxStateAgeMs: context.maxStateAgeMs }),
      nowMs,
    });
    switch (outcome) {
      case 'ready':
        return { ready: true, terminal: null };
      case 'not-yet':
        return { ready: false, terminal: null };
      default:
        return { ready: false, terminal: outcome };
    }
  }

  async function processLivenessReadiness(
    unit: string,
    options: HostAppsReadOptions,
  ): Promise<{ ready: boolean; terminal: ReadinessOutcome | null }> {
    const observed = await driver.observe(unit, options);
    return { ready: stateOf(observed) === 'running', terminal: null };
  }

  async function waitForReadiness(
    probe: ManagedBootProbe | { url: string; timeoutMs: number },
    context?: HostAppsReadinessContext,
    options: HostAppsReadOptions = {},
  ): Promise<ReadinessVerdict> {
    const resolved = normalizeManagedBootProbe(probe);
    const applicationState = context?.applicationState;
    /*
     * The marker belongs to the moment before the process was touched. Taken
     * here it would already be later than a fast application's own publication.
     */
    const notBefore = applicationState?.requireFreshState
      ? (applicationState.markedAt ?? now().toISOString())
      : null;
    let ask: (
      remainingMs: number,
    ) => Promise<{ ready: boolean; terminal: ReadinessOutcome | null }>;
    if (resolved.kind === 'http') {
      const url = resolved.url;
      const probeOptions =
        resolved.headers !== undefined
          ? { ...options, headers: resolved.headers }
          : options;
      ask = async (remainingMs) => ({
        ready: await driver.probe(
          url,
          Math.min(remainingMs, PROBE_ATTEMPT_MAX_MS),
          probeOptions,
        ),
        terminal: null,
      });
    } else if (resolved.kind === 'process') {
      const unit = context?.unit;
      if (!unit) return { outcome: 'probe-failed' };
      ask = () => processLivenessReadiness(unit, options);
    } else if (
      applicationState &&
      applicationState.passport.declaration.stateExporter !== undefined
    ) {
      ask = () => applicationStateReadiness(applicationState, notBefore);
    } else {
      /*
       * Sealed manifests written before `kind: 'process'` existed recorded
       * `application-state` on non-HTTP units without a `stateExporter`. When
       * no state exporter is declared, verify the systemd unit's live running
       * state instead of waiting for a snapshot file that nothing writes; when
       * no unit is bound either, fail closed.
       */
      const unit = context?.unit;
      if (!unit) return { outcome: 'probe-failed' };
      ask = () => processLivenessReadiness(unit, options);
    }
    const deadline = nowMs() + resolved.timeoutMs;
    do {
      options.signal?.throwIfAborted();
      const remaining = deadline - nowMs();
      if (remaining <= 0) break;
      let answer: { ready: boolean; terminal: ReadinessOutcome | null };
      try {
        answer = await ask(remaining);
      } catch (cause) {
        options.signal?.throwIfAborted();
        return { outcome: 'probe-failed', cause };
      }
      options.signal?.throwIfAborted();
      if (answer.ready) return { outcome: 'ready' };
      if (answer.terminal) return { outcome: answer.terminal };
      const pause = Math.min(READINESS_POLL_MS, deadline - nowMs());
      if (pause > 0) {
        await sleep(pause, options.signal);
        options.signal?.throwIfAborted();
      }
    } while (nowMs() < deadline);
    return { outcome: 'readiness-timeout' };
  }

  return { waitForReadiness };
}
