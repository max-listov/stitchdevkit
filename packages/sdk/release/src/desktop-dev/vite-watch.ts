import type { ModuleFailure, PageWalk } from './vite-graph.ts';

/**
 * Pure supervision state machine for a dev server (Vite).
 *
 * Restarts Vite alone for two conditions that outlive reloads:
 * - silence measured strictly from `firstUnansweredAt = askedAt` (never counting `walkPage` time),
 *   deferred while the process tree's cumulative CPU share stays at or above `busyShare` up to
 *   `maxSilenceLimitMs`;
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
}

export const VITE_WATCH_LIMITS: ViteWatchLimits = {
  probeIntervalMs: 15_000,
  probeTimeoutMs: 30_000,
  silenceLimitMs: 120_000,
  minUnansweredProbes: 3,
  maxSilenceLimitMs: 600_000,
  walkIntervalMs: 30_000,
  brokenLimitMs: 60_000,
  busyShare: 0.1,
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

/** Whether a silent Vite is actively burning CPU and should be spared until `maxSilenceLimitMs`. */
export function workingThroughSilence(
  silentMs: number,
  share: number | null,
  limits: ViteWatchLimits,
): boolean {
  return (
    share !== null && share >= limits.busyShare && silentMs < limits.maxSilenceLimitMs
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
  walk(): Promise<PageWalk>;
  gate(): string | null | Promise<string | null>;
  releaseGate(): void | Promise<void>;
  restart(verdict: ViteRestartVerdict): Promise<void>;
  log(message: string): void;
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
  let answersUnderSeal: number | null = null;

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
      const share = await ports.cpuShare();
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
      if (
        verdict.kind === 'restart' &&
        workingThroughSilence(verdict.silentMs, share, limits)
      ) {
        if (!workingSaid) {
          ports.log(
            `silent for ${Math.round(verdict.silentMs / 1_000)} s but working (${Math.round((share ?? 0) * 100)} % of a core ` +
              `since the last question): no restart while busy, ceiling ${limits.maxSilenceLimitMs / 1_000} s`,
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
      await ports.sleep(Math.max(0, askedAt + limits.probeIntervalMs - ports.now()));
    }
  }

  try {
    await watchLoop();
  } finally {
    if (answersUnderSeal !== null) await ports.releaseGate();
  }
}
