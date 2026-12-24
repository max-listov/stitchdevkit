import type { ModuleFailure, PageWalk } from './vite-graph.ts';

/**
 * Pure supervision state machine for a dev server (Vite).
 *
 * Restarts Vite alone for two conditions that outlive reloads:
 * - silence measured strictly from `firstUnansweredAt = askedAt` (never counting `walkPage` time),
 *   deferred while the process tree works (`workingThroughSilence`), up to `silenceCeiling`;
 * - broken module graph (`outdated`, `stale-resolution`, `stale-module`), keyed by
 *   `${failure.kind}:${failure.path}` so an unhealed failure never loops restarts while a new
 *   failure kind on the same path still triggers recovery.
 */

export interface ViteWatchLimits {
  readonly probeIntervalMs: number;
  readonly probeTimeoutMs: number;
  readonly silenceLimitMs: number;
  readonly minUnansweredProbes: number;
  readonly maxSilenceLimitMs: number;
  readonly walkIntervalMs: number;
  readonly brokenLimitMs: number;
  readonly busyShare: number;
  /**
   * How long one read of the process table (`ps`) or of a port's listener (`lsof`) may take. On a
   * machine with a load average of 48 one took longer than five seconds; a read that does not
   * answer in time is an unknown, never the end of the supervision.
   */
  readonly processTableTimeoutMs?: number;
  /** The wait after the first failed step of the watch; it doubles with each failure in a row. */
  readonly failureBackoffMs?: number;
  /** The longest wait between two attempts of a step that keeps failing. */
  readonly maxFailureBackoffMs?: number;
}

/** Limits with every bound named; a caller's limits are read through `resolvedViteWatchLimits`. */
type ResolvedViteWatchLimits = Required<ViteWatchLimits>;

/** The caller's limits, each bound it leaves out taken from `VITE_WATCH_LIMITS`. */
export function resolvedViteWatchLimits(
  limits: ViteWatchLimits,
): ResolvedViteWatchLimits {
  return { ...VITE_WATCH_LIMITS, ...limits };
}

export const VITE_WATCH_LIMITS: ResolvedViteWatchLimits = {
  probeIntervalMs: 15_000,
  probeTimeoutMs: 30_000,
  silenceLimitMs: 120_000,
  minUnansweredProbes: 3,
  maxSilenceLimitMs: 600_000,
  walkIntervalMs: 30_000,
  brokenLimitMs: 60_000,
  busyShare: 0.1,
  processTableTimeoutMs: 5_000,
  failureBackoffMs: 15_000,
  maxFailureBackoffMs: 300_000,
};

export interface ViteWatchState {
  readonly startedAt: number;
  readonly lastAnswerAt: number | null;
  readonly firstUnansweredAt: number | null;
  readonly unansweredProbes: number;
  readonly restartsWithoutAnswer: number;
}

export type ViteVerdict =
  | { readonly kind: 'answering' }
  | { readonly kind: 'waiting'; readonly silentMs: number }
  | {
      readonly kind: 'restart';
      readonly silentMs: number;
      readonly unansweredProbes: number;
      readonly limitMs: number;
    };

export type ViteRestartVerdict =
  | {
      readonly cause: 'silent';
      readonly silentMs: number;
      readonly unansweredProbes: number;
      readonly limitMs: number;
      readonly cpuShare: number | null;
    }
  | {
      readonly cause: 'broken-page';
      readonly brokenMs: number;
      readonly modules: number;
      readonly failures: readonly ModuleFailure[];
    };

export function initialViteWatch(startedAt: number): ViteWatchState {
  return {
    startedAt,
    lastAnswerAt: null,
    firstUnansweredAt: null,
    unansweredProbes: 0,
    restartsWithoutAnswer: 0,
  };
}

export function silenceLimit(state: ViteWatchState, limits: ViteWatchLimits): number {
  return Math.min(
    limits.silenceLimitMs * 2 ** state.restartsWithoutAnswer,
    limits.maxSilenceLimitMs,
  );
}

/**
 * Decide the silence state for one probe.
 * Silence is counted strictly from `firstUnansweredAt = askedAt`, never from `lastAnswerAt`, so
 * observer time spent inside `walkPage()` never inflates silence duration.
 */
export function judgeProbe(
  state: ViteWatchState,
  answered: boolean,
  askedAt: number,
  at: number,
  limits: ViteWatchLimits,
): { readonly state: ViteWatchState; readonly verdict: ViteVerdict } {
  if (answered) {
    return {
      state: {
        ...state,
        lastAnswerAt: at,
        firstUnansweredAt: null,
        unansweredProbes: 0,
        restartsWithoutAnswer: 0,
      },
      verdict: { kind: 'answering' },
    };
  }
  const firstUnansweredAt = state.firstUnansweredAt ?? askedAt;
  const next: ViteWatchState = {
    ...state,
    firstUnansweredAt,
    unansweredProbes: state.unansweredProbes + 1,
  };
  const silentMs = Math.max(0, at - firstUnansweredAt);
  const limitMs = silenceLimit(state, limits);
  if (silentMs >= limitMs && next.unansweredProbes >= limits.minUnansweredProbes) {
    return {
      state: next,
      verdict: {
        kind: 'restart',
        silentMs,
        unansweredProbes: next.unansweredProbes,
        limitMs,
      },
    };
  }
  return { state: next, verdict: { kind: 'waiting', silentMs } };
}

/**
 * How long a silent Vite that works is spared. On a machine with a core to spare it is
 * `maxSilenceLimitMs`; where processes queue for one, the same work takes as many times longer as the
 * tree gets less than a whole core.
 */
function silenceCeiling(
  share: number | null,
  limits: ViteWatchLimits,
  fairShare: number,
): number {
  if (fairShare >= 1) return limits.maxSilenceLimitMs;
  return limits.maxSilenceLimitMs / Math.max(Math.min(share ?? 0, 1), fairShare);
}

/**
 * Whether a silent Vite works and should be spared until `silenceCeiling`.
 *
 * `fairShare` is the part of a core one process can count on: `1` on a free machine, a tenth when ten
 * processes queue for each core. A share is judged against it, because on such a machine a small one is
 * the sign of a process that is kept waiting and not of one that hangs, and a restart only throws
 * away the work it has managed. Below even that share, `asksForCore` tells the two apart: a process that
 * waits for a core stands in the run queue, and one that hangs sleeps. Its share may even read zero: `ps`
 * of Linux counts whole seconds. A share that could not be read
 * says nothing against the process, so it is spared too; one that sleeps through the silence is not.
 */
export function workingThroughSilence(
  silentMs: number,
  share: number | null,
  limits: ViteWatchLimits,
  fairShare = 1,
  asksForCore = false,
): boolean {
  return (
    silentMs < silenceCeiling(share, limits, fairShare) &&
    (share === null ||
      share >= limits.busyShare * fairShare ||
      (fairShare < 1 && asksForCore))
  );
}

export function afterRestart(state: ViteWatchState, startedAt: number): ViteWatchState {
  return {
    startedAt,
    lastAnswerAt: null,
    firstUnansweredAt: null,
    unansweredProbes: 0,
    restartsWithoutAnswer: state.restartsWithoutAnswer + 1,
  };
}

export interface PageWatchState {
  readonly brokenSince: number | null;
  readonly restartedFor: string | null;
  readonly held: string | null;
}

export type PageVerdict =
  | { readonly kind: 'healthy' }
  | { readonly kind: 'inconclusive'; readonly unanswered: string }
  | { readonly kind: 'code'; readonly failures: readonly ModuleFailure[] }
  | {
      readonly kind: 'broken';
      readonly failures: readonly ModuleFailure[];
      readonly brokenMs: number;
    }
  | { readonly kind: 'held'; readonly failures: readonly ModuleFailure[] }
  | {
      readonly kind: 'restart';
      readonly failures: readonly ModuleFailure[];
      readonly brokenMs: number;
    };

export const INITIAL_PAGE_WATCH: PageWatchState = {
  brokenSince: null,
  restartedFor: null,
  held: null,
};

/** Composite anti-loop identity keyed by both failure kind and module path. */
export function failureKey(failures: readonly ModuleFailure[]): string {
  return failures
    .map((failure) => `${failure.kind}:${failure.path}`)
    .sort()
    .join('\n');
}

export function judgeWalk(
  state: PageWatchState,
  walk: PageWalk,
  at: number,
  limits: ViteWatchLimits,
): { readonly state: PageWatchState; readonly verdict: PageVerdict } {
  if (!walk.complete) {
    return { state, verdict: { kind: 'inconclusive', unanswered: walk.unanswered } };
  }
  const healable = walk.failures.filter((failure) => failure.kind !== 'code');
  if (healable.length === 0) {
    const verdict: PageVerdict =
      walk.failures.length > 0
        ? { kind: 'code', failures: walk.failures }
        : { kind: 'healthy' };
    return { state: INITIAL_PAGE_WATCH, verdict };
  }
  const key = failureKey(healable);
  if (key === state.held) {
    return { state, verdict: { kind: 'held', failures: healable } };
  }
  const brokenSince = state.brokenSince ?? at;
  const brokenMs = at - brokenSince;
  if (brokenMs < limits.brokenLimitMs) {
    return {
      state: { ...state, brokenSince },
      verdict: { kind: 'broken', failures: healable, brokenMs },
    };
  }
  if (key === state.restartedFor) {
    return {
      state: { ...state, brokenSince, held: key },
      verdict: { kind: 'held', failures: healable },
    };
  }
  return {
    state: { ...state, brokenSince },
    verdict: { kind: 'restart', failures: healable, brokenMs },
  };
}

export function afterPageRestart(
  state: PageWatchState,
  failures: readonly ModuleFailure[],
): PageWatchState {
  return {
    brokenSince: null,
    restartedFor: failureKey(failures),
    held: state.held,
  };
}

export interface ViteWatchPorts {
  now(): number;
  sleep(ms: number): Promise<void>;
  probe(timeoutMs: number): Promise<boolean>;
  cpuShare(): number | null | Promise<number | null>;
  /** The part of a core one process can count on now, above 0 and at most 1; a free machine without it. */
  fairShare?(): number;
  /** Whether a process of the tree was running or ready to run when `cpuShare` was last read. */
  asksForCore?(): boolean;
  walk(): Promise<PageWalk>;
  gate(): string | null | Promise<string | null>;
  releaseGate(): void | Promise<void>;
  restart(verdict: ViteRestartVerdict): Promise<void>;
  log(message: string): void;
  /** One failed step of the watch, after it is logged: for the supervisor's event journal. */
  stepFailed?(failure: ViteWatchStepFailure): void;
}

export interface ViteWatchStepFailure {
  readonly step: 'cpu-share' | 'watch';
  readonly error: string;
  /** Failures of this step in a row, this one included. */
  readonly inARow: number;
  /** How long the watch waits before the next attempt; `0` for a measurement read as unknown. */
  readonly retryInMs: number;
}

/** The wait after the `inARow`-th failure in a row: `failureBackoffMs`, doubling, capped. */
function failureBackoff(
  inARow: number,
  limits: Pick<ResolvedViteWatchLimits, 'failureBackoffMs' | 'maxFailureBackoffMs'>,
): number {
  return Math.min(
    limits.failureBackoffMs * 2 ** Math.max(0, inARow - 1),
    limits.maxFailureBackoffMs,
  );
}

/*
 * A failure is said on the first, second, fourth, eighth… in a row, so a step that never recovers
 * leaves a line per doubling rather than one per attempt.
 */
function sayFailure(inARow: number): boolean {
  return (inARow & (inARow - 1)) === 0;
}

function describedFailures(failures: readonly ModuleFailure[]): string {
  const shown = failures
    .slice(0, 3)
    .map((failure) => `${failure.answer} ${failure.path}`);
  const rest = failures.length - shown.length;
  return `${shown.join('; ')}${rest > 0 ? `; ${rest} more` : ''}`;
}

function pageLogLine(verdict: PageVerdict): string | null {
  switch (verdict.kind) {
    case 'code':
      return `the page fails on its code, not on dev server state — no restart: ${describedFailures(verdict.failures)}`;
    case 'broken':
      return `the page cannot load ${verdict.failures.length} module(s) a dev server restart heals: ${describedFailures(verdict.failures)}`;
    case 'held':
      return `a restart did not heal ${verdict.failures.length} module(s); no repeat restart for the same failures: ${describedFailures(verdict.failures)}`;
    default:
      return null;
  }
}

export async function watchVite(
  ports: ViteWatchPorts,
  limits: ViteWatchLimits,
  signal: AbortSignal,
): Promise<void> {
  let state = initialViteWatch(ports.now());
  let page = INITIAL_PAGE_WATCH;
  let lastWalkAt: number | null = null;
  let lastPageLine: string | null = null;
  let lastGateLine: string | null = null;
  let workingSaid = false;
  /* Probes since the tree was last seen ready to run: one look in fifteen seconds may meet it asleep. */
  let probesSinceReady = Number.POSITIVE_INFINITY;
  let answersUnderSeal: number | null = null;
  const bounds = resolvedViteWatchLimits(limits);
  let cpuFailures = 0;
  let watchFailures = 0;
  let lastWatchFailureAt = 0;

  function failed(failure: ViteWatchStepFailure): void {
    if (sayFailure(failure.inARow)) {
      const retry =
        failure.retryInMs > 0
          ? `; retry in ${Math.round(failure.retryInMs / 1_000)} s`
          : '; read as unknown';
      ports.log(
        `watch step ${failure.step} failed (${failure.inARow} in a row): ${failure.error}${retry}`,
      );
    }
    ports.stepFailed?.(failure);
  }

  /** The tree's CPU share, or `null` when it cannot be read: an unknown, not a reason to stop. */
  async function cpuShare(): Promise<number | null> {
    try {
      const share = await ports.cpuShare();
      cpuFailures = 0;
      return share;
    } catch (error) {
      if (signal.aborted) throw error;
      cpuFailures += 1;
      failed({
        step: 'cpu-share',
        error: String(error),
        inARow: cpuFailures,
        retryInMs: 0,
      });
      return null;
    }
  }

  async function restartThroughGate(verdict: ViteRestartVerdict): Promise<boolean> {
    const refusal = await ports.gate();
    if (refusal !== null) {
      const line = `restart waits for the restart gate: ${refusal}`;
      if (line !== lastGateLine) ports.log(line);
      lastGateLine = line;
      return false;
    }
    lastGateLine = null;
    answersUnderSeal = 0;
    if (signal.aborted) return false;
    await ports.restart(verdict);
    return true;
  }

  async function watchLoop(): Promise<void> {
    while (!signal.aborted) {
      const askedAt = ports.now();
      const answered = await ports.probe(limits.probeTimeoutMs);
      if (signal.aborted) return;
      const share = await cpuShare();
      if (signal.aborted) return;
      if (answered) workingSaid = false;
      if (answered && answersUnderSeal !== null) {
        answersUnderSeal += 1;
        if (answersUnderSeal >= 2) {
          await ports.releaseGate();
          answersUnderSeal = null;
        }
      }
      const judged = judgeProbe(state, answered, askedAt, ports.now(), limits);
      state = judged.state;
      const verdict = judged.verdict;
      if (
        verdict.kind === 'waiting' &&
        state.unansweredProbes === limits.minUnansweredProbes
      ) {
        ports.log(
          `no answer for ${Math.round(verdict.silentMs / 1_000)} s (${state.unansweredProbes} probes); ` +
            `restart after ${silenceLimit(state, limits) / 1_000} s`,
        );
      }
      const fairShare = ports.fairShare?.() ?? 1;
      probesSinceReady = ports.asksForCore?.() === true ? 0 : probesSinceReady + 1;
      if (
        verdict.kind === 'restart' &&
        workingThroughSilence(
          verdict.silentMs,
          share,
          limits,
          fairShare,
          probesSinceReady < limits.minUnansweredProbes,
        )
      ) {
        if (!workingSaid) {
          const got =
            share === null
              ? 'its share of a core is not known'
              : `working, ${(share * 100).toFixed(1)} % of a core since the last question`;
          const machine =
            fairShare < 1
              ? ` on a machine that has ${(fairShare * 100).toFixed(1)} % of a core per process`
              : '';
          ports.log(
            `silent for ${Math.round(verdict.silentMs / 1_000)} s and ${got}${machine}: no restart yet, ` +
              `ceiling ${Math.round(silenceCeiling(share, limits, fairShare) / 1_000)} s`,
          );
        }
        workingSaid = true;
      } else if (verdict.kind === 'restart') {
        const { silentMs, unansweredProbes, limitMs } = verdict;
        if (
          await restartThroughGate({
            cause: 'silent',
            silentMs,
            unansweredProbes,
            limitMs,
            cpuShare: share,
          })
        ) {
          state = afterRestart(state, ports.now());
          workingSaid = false;
          probesSinceReady = Number.POSITIVE_INFINITY;
          lastWalkAt = null;
          continue;
        }
        if (signal.aborted) return;
      }
      if (
        verdict.kind === 'answering' &&
        (lastWalkAt === null || ports.now() - lastWalkAt >= limits.walkIntervalMs)
      ) {
        lastWalkAt = ports.now();
        const walk = await ports.walk();
        if (signal.aborted) return;
        const walked = judgeWalk(page, walk, ports.now(), limits);
        page = walked.state;
        const line = pageLogLine(walked.verdict);
        if (line && line !== lastPageLine) ports.log(line);
        if (walked.verdict.kind !== 'inconclusive') lastPageLine = line;
        if (walked.verdict.kind === 'restart') {
          const { failures, brokenMs } = walked.verdict;
          if (
            await restartThroughGate({
              cause: 'broken-page',
              brokenMs,
              modules: walk.modules,
              failures,
            })
          ) {
            page = afterPageRestart(page, failures);
            state = afterRestart(state, ports.now());
            lastWalkAt = null;
            continue;
          }
          if (signal.aborted) return;
        }
      }
      if (signal.aborted) return;
      /*
       * Failures in a row end only after a quiet `maxFailureBackoffMs`: a step attempted less often
       * than the probe (the page walk) fails between clean iterations, and counting those as
       * recoveries kept its wait at the first step for ever.
       */
      if (
        watchFailures > 0 &&
        ports.now() - lastWatchFailureAt >= bounds.maxFailureBackoffMs
      ) {
        watchFailures = 0;
      }
      await ports.sleep(Math.max(0, askedAt + limits.probeIntervalMs - ports.now()));
    }
  }

  /*
   * A step of the watch that throws — a process table read under load, a listener lookup, a gate —
   * is logged and tried again after a growing wait. It once ended the supervision with code 1, and
   * the desktop stand around it restarted whole, closing every window, because `ps` took longer
   * than five seconds on a loaded machine.
   */
  async function guardedWatch(): Promise<void> {
    while (!signal.aborted) {
      try {
        await watchLoop();
        return;
      } catch (error) {
        if (signal.aborted) throw error;
        watchFailures += 1;
        lastWatchFailureAt = ports.now();
        const retryInMs = failureBackoff(watchFailures, bounds);
        failed({ step: 'watch', error: String(error), inARow: watchFailures, retryInMs });
        await ports.sleep(retryInMs);
      }
    }
  }

  try {
    await guardedWatch();
  } finally {
    if (answersUnderSeal !== null) await ports.releaseGate();
  }
}
