import { sleepAbortable } from '../../../src/abortable-sleep.ts';
import { DesktopDevError, isDesktopDevError } from './errors.ts';
import { liftRestartSeal, placeRestartSeal } from './restart-seal.ts';

/** Default maximum wait for active work to complete before a build/lockfile restart gives up. */
export const DEV_RESTART_WAIT_MS = 11 * 60 * 1_000;

export type RestartGateOutcome = 'sealed' | 'idle' | 'no-app' | 'forced';

export interface RestartGateProbes {
  appRunning(): boolean | Promise<boolean>;
  activeWork(): readonly string[] | Promise<readonly string[]>;
  seal(holder: number): void | Promise<void>;
  lift(holder: number): void | Promise<void>;
}

export interface RestartGateOptions {
  readonly force?: boolean;
  readonly holder?: number;
}

export interface AwaitRestartGateOptions extends RestartGateOptions {
  readonly waitMs: number;
  readonly pollMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly onWait?: (error: DesktopDevError) => void;
}

export interface CreateRestartGateProbesOptions {
  readonly sealDirectory: string;
  readonly appRunning: () => boolean | Promise<boolean>;
  readonly activeWork?: () => readonly string[] | Promise<readonly string[]>;
}

/** Build `RestartGateProbes` backed by file seals in `sealDirectory` and a consumer `activeWork` check. */
export function createRestartGateProbes(
  options: CreateRestartGateProbesOptions,
): RestartGateProbes {
  return {
    appRunning: options.appRunning,
    activeWork: options.activeWork ?? (() => []),
    seal(holder) {
      placeRestartSeal(options.sealDirectory, holder);
    },
    lift(holder) {
      liftRestartSeal(options.sealDirectory, holder);
    },
  };
}

/**
 * Single-pass restart gate check. Places the holder seal *before* inspecting `activeWork` so that
 * any new work started concurrently either sees the seal or is seen by `activeWork`. Lifts the
 * seal before throwing `DEV_RESTART_WORK_ACTIVE` or propagating probe errors.
 */
export async function prepareDesktopDevRestart(
  options: RestartGateOptions,
  probes: RestartGateProbes,
): Promise<RestartGateOutcome> {
  if (options.force) return 'forced';
  if (!(await probes.appRunning())) return 'no-app';
  const { holder } = options;
  if (holder !== undefined) {
    try {
      await probes.seal(holder);
    } catch (error) {
      try {
        await probes.lift(holder);
      } catch {
        // tolerates: best-effort seal rollback when seal placement fails mid-way; original error takes precedence.
      }
      throw error;
    }
  }
  let active: readonly string[];
  try {
    active = await probes.activeWork();
  } catch (error) {
    if (holder !== undefined) await probes.lift(holder);
    throw error;
  }
  if (active.length > 0) {
    if (holder !== undefined) await probes.lift(holder);
    throw new DesktopDevError(
      'DEV_RESTART_WORK_ACTIVE',
      `Active work blocks desktop-dev restart: ${active.join(', ')}`,
      { activeWork: active },
    );
  }
  return holder === undefined ? 'idle' : 'sealed';
}

/**
 * Poll the restart gate until it opens or `waitMs` elapses. Retries strictly on typed
 * `DEV_RESTART_WORK_ACTIVE` refusals and rethrows all other failures immediately.
 */
export async function awaitDesktopDevRestart(
  options: AwaitRestartGateOptions,
  probes: RestartGateProbes,
): Promise<RestartGateOutcome> {
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? ((ms) => sleepAbortable(ms, options.signal));
  const pollMs = options.pollMs ?? 1_000;
  const deadline = now() + options.waitMs;
  let notified = false;
  for (;;) {
    options.signal?.throwIfAborted();
    try {
      return await prepareDesktopDevRestart(options, probes);
    } catch (error) {
      if (!isDesktopDevError(error, 'DEV_RESTART_WORK_ACTIVE') || now() >= deadline) {
        throw error;
      }
      if (!notified) {
        options.onWait?.(error);
        notified = true;
      }
    }
    await sleep(pollMs);
  }
}
