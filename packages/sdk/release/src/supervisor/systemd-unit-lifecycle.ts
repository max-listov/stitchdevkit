import {
  effectiveSystemdRestartBackoff,
  type SystemdHandshake,
  type SystemdRestartBackoff,
} from '../contract/systemd-policy.ts';

/**
 * How a unit says it has started and how it comes back, rendered once for every unit this package
 * writes: the revision-bound unit of a release and the unit of a DEV stand. Two renderings of one
 * directive are two places for it to differ.
 */

/**
 * The service sub-states in which the process has ended and systemd holds the unit until its
 * restart delay passes (`systemctl --state=help` on systemd 259). The unit reads `activating`
 * throughout, so a reader that looks only at `ActiveState` calls a crash loop a start.
 */
const RESTART_PENDING_SUBSTATES: ReadonlySet<string> = new Set([
  'auto-restart',
  'auto-restart-queued',
  'dead-before-auto-restart',
  'failed-before-auto-restart',
]);

/** Whether the unit's process ended and systemd is waiting to start it again. */
export function systemdUnitAwaitsRestart(unit: { readonly subState: string }): boolean {
  return RESTART_PENDING_SUBSTATES.has(unit.subState);
}

/**
 * How many automatic restarts make a waiting unit a crash loop rather than a process that ended
 * once. systemd counts them (`NRestarts`) from the last start it was asked for — a release, an
 * operator's `start` or `restart` — so a role that has served since its release and failed once
 * reads `failed`, and one that has failed three times since reads `crash-looping`.
 */
export const CRASH_LOOP_RESTARTS = 3;

/**
 * Whether the unit is in a crash loop: waiting for a restart after `CRASH_LOOP_RESTARTS` or more
 * of them, or with its next delay already at the ceiling of its backoff (`RestartMaxDelayUSec`),
 * which a unit reaches only by failing again and again.
 */
export function systemdUnitCrashLoops(unit: {
  readonly subState: string;
  readonly restarts: number | null;
  readonly nextRestartDelayMs?: number | null | undefined;
  readonly restartMaxDelayMs?: number | null | undefined;
}): boolean {
  if (!systemdUnitAwaitsRestart(unit)) return false;
  if ((unit.restarts ?? 0) >= CRASH_LOOP_RESTARTS) return true;
  const ceiling = unit.restartMaxDelayMs ?? null;
  const next = unit.nextRestartDelayMs ?? null;
  return ceiling !== null && ceiling > 0 && next !== null && next >= ceiling;
}

/**
 * Who may send the readiness message (`NotifyAccess=`): the unit's main process alone when that
 * process is the application, every process of the unit when the main process only launches it.
 *
 * Measured on systemd 259 under `User=nobody`, the application sending `READY=1` itself: run as
 * `ExecStart=bun app.ts`, `main` and `exec` both took the message; run as `ExecStart=bun run start`
 * (a package script, so the sender is a child of the main process), `main` and `exec` both timed
 * out and only `all` took it.
 */
export type SystemdNotifySender = 'main-process' | 'launched-child';

/**
 * The start type of a long-running unit.
 *
 * `simple` counts the unit started once the process is forked. A handshake makes it `notify`:
 * started when the process sends `READY=1`, failed when it sends nothing within `timeoutMs`.
 */
export function renderServiceStartDirectives(
  handshake: SystemdHandshake | undefined,
  sender: SystemdNotifySender,
): string[] {
  if (!handshake) return ['Type=simple'];
  return [
    'Type=notify',
    `NotifyAccess=${sender === 'main-process' ? 'main' : 'all'}`,
    `TimeoutStartSec=${handshake.timeoutMs}ms`,
  ];
}

export interface SystemdRestartDeclaration {
  condition: 'always' | 'on-failure' | 'no';
  delayMs: number;
  backoff?: SystemdRestartBackoff | undefined;
}

/**
 * `Restart=` with its delay and the backoff that lengthens it (`RestartSteps=`,
 * `RestartMaxDelaySec=`). A unit that never restarts carries neither.
 */
export function renderRestartDirectives(restart: SystemdRestartDeclaration): string[] {
  if (restart.condition === 'no') return ['Restart=no'];
  const backoff = effectiveSystemdRestartBackoff(restart);
  if (backoff.maxDelayMs < restart.delayMs) {
    throw new Error(
      `restart backoff maxDelayMs ${backoff.maxDelayMs} is shorter than the restart delay ${restart.delayMs}ms`,
    );
  }
  return [
    `Restart=${restart.condition}`,
    `RestartSec=${restart.delayMs}ms`,
    `RestartSteps=${backoff.steps}`,
    `RestartMaxDelaySec=${backoff.maxDelayMs}ms`,
  ];
}
