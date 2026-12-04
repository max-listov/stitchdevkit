import {
  ambientEnvironmentWithoutInspector,
  commandText,
  runFiniteCommand,
} from '../../../src/command.ts';
import { errnoCodeOf } from '../../../src/os-errno.ts';

/** Default poll interval watching the leader's PID independently of inherited pipe closure. */
export const DEFAULT_LEADER_POLL_MS = 1_000;

const PS_STATE_TIMEOUT_MS = 5_000;
const PS_STATE_MAX_BYTES = 16 * 1024;

export interface ProcessGoneOptions {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly killZero?: (pid: number) => void;
  readonly queryState?: (pid: number) => Promise<string | null>;
}

async function queryProcessState(
  pid: number,
  env?: Readonly<Record<string, string | undefined>>,
): Promise<string | null> {
  const outcome = await runFiniteCommand({
    argv: ['ps', '-o', 'stat=', '-p', String(pid)],
    environment: ambientEnvironmentWithoutInspector({}, env),
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: PS_STATE_MAX_BYTES } },
    timeoutMs: PS_STATE_TIMEOUT_MS,
  });
  if (outcome.exitCode !== 0) return null;
  const state = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' });
  return state === '' ? null : state;
}

/**
 * Whether `pid` is gone: `ESRCH`, or a same-UID process that vanished or became a zombie (`Z*`)
 * in the process table. Never returns `true` on `EPERM` so a live foreign-UID process is never
 * misclassified as exited.
 */
export async function processGone(
  pid: number,
  options: ProcessGoneOptions = {},
): Promise<boolean> {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const killZero = options.killZero ?? ((target) => process.kill(target, 0));
  try {
    killZero(pid);
  } catch (error) {
    const code = errnoCodeOf(error);
    if (code === 'ESRCH') return true;
    if (code === 'EPERM') return false;
    throw error;
  }
  const state = options.queryState
    ? await options.queryState(pid)
    : await queryProcessState(pid, options.env);
  return state === null || state === '' || state.startsWith('Z');
}

/** Structural subset of a child process needed to observe leader exit without leaking runtime types. */
export interface LeaderProcessLike {
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: string | null;
  on(
    event: 'exit',
    listener: (code: number | null, signal: string | null) => void,
  ): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
}

export interface LeaderExitOptions {
  readonly pollMs?: number;
  readonly gone?: (pid: number) => Promise<boolean>;
}

export interface LeaderExitWatcher {
  stop(): void;
}

/**
 * Observe a process-group leader's exit via both Node/Bun's `exit` event and an independent
 * process-table poll, invoking `finish` at most once even if descendants keep inherited pipes open.
 */
export function onDesktopDevLeaderExit(
  child: LeaderProcessLike,
  finish: (code: number | null, signal: string | null) => Promise<void>,
  options: LeaderExitOptions = {},
): LeaderExitWatcher {
  const pollMs = options.pollMs ?? DEFAULT_LEADER_POLL_MS;
  const gone = options.gone ?? processGone;
  let finishing = false;
  let polling = false;
  let poll: ReturnType<typeof setInterval> | undefined;

  function exited(code: number | null, signal: string | null): void {
    if (finishing) return;
    finishing = true;
    if (poll !== undefined) clearInterval(poll);
    void finish(code, signal);
  }

  child.on('exit', exited);
  child.on('error', () => exited(1, null));

  const pid = child.pid;
  if (pid !== undefined) {
    poll = setInterval(() => {
      if (finishing || polling) return;
      polling = true;
      void gone(pid)
        .then((isGone) => {
          if (isGone) exited(child.exitCode, child.signalCode);
        })
        // tolerates: transient ps lookup failure while polling leader exit; next tick retries.
        .catch(() => undefined)
        .finally(() => {
          polling = false;
        });
    }, pollMs);
    poll.unref();
  }

  return {
    stop() {
      finishing = true;
      if (poll !== undefined) clearInterval(poll);
    },
  };
}
