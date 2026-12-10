import path from 'node:path';
import { scalarProperty } from '../foreign-text/systemctl.ts';
import { readScheduledRuns } from '../supervisor/systemd-schedule-units.ts';
import type { HostAppRow, HostAppSchedule } from './contract.ts';
import type {
  HostAppsDriver,
  HostAppsSystemdObservation,
  HostAppsTimerObservation,
} from './driver-contract.ts';
import type { HostAppsReadOptions } from './read-options.ts';
import { nullableInteger, systemdDurationUsec } from './systemd-observation.ts';

/**
 * The row of a scheduled role. Its service is a `oneshot` that is `inactive` between runs, which
 * for a role that stays up would read `missing`; so its state comes from its timer and from the
 * records systemd wrote as its last run started and ended (`readScheduledRuns`).
 */

export const TIMER_OBSERVATION_PROPERTIES = [
  'Id',
  'LoadState',
  'ActiveState',
  'NextElapseUSecRealtime',
  'NextElapseUSecMonotonic',
];

/**
 * A timer as `systemctl show --timestamp=unix` reports it. An answer without its load or active
 * state says nothing of the timer, so it is refused: the row reads observer-unknown, not stopped.
 */
export function timerObservation(
  timer: string,
  fields: Map<string, string[]>,
): HostAppsTimerObservation {
  const observed = scalarProperty(fields, 'Id');
  if (observed && observed !== timer)
    throw new Error('systemd returned a different timer');
  const realtime = /^@(\d+)$/.exec(
    scalarProperty(fields, 'NextElapseUSecRealtime') ?? '',
  );
  const seconds = nullableInteger(realtime?.[1]);
  const monotonic = systemdDurationUsec(
    scalarProperty(fields, 'NextElapseUSecMonotonic'),
  );
  const loadState = scalarProperty(fields, 'LoadState');
  const activeState = scalarProperty(fields, 'ActiveState');
  if (!loadState || !activeState)
    throw new Error('systemd reported the timer without LoadState and ActiveState');
  return {
    timer,
    loadState,
    activeState,
    nextElapseRealtimeUsec:
      seconds === null || seconds === 0 ? null : seconds * 1_000_000,
    nextElapseMonotonicUsec: monotonic === null || monotonic === 0 ? null : monotonic,
  };
}

/** When the timer elapses next, on the wall clock: a monotonic instant is counted from boot. */
function nextRunAt(
  timer: HostAppsTimerObservation,
  capturedAt: string,
  uptimeSeconds: number | null,
): string | null {
  if (timer.nextElapseRealtimeUsec !== null)
    return new Date(timer.nextElapseRealtimeUsec / 1_000).toISOString();
  if (timer.nextElapseMonotonicUsec === null || uptimeSeconds === null) return null;
  const bootedAtMs = Date.parse(capturedAt) - uptimeSeconds * 1_000;
  return new Date(
    Math.round(bootedAtMs + timer.nextElapseMonotonicUsec / 1_000),
  ).toISOString();
}

/**
 * What a scheduled role's row says from its service and its timer alone, without run records: a DEV
 * stand writes none, so its last run is not known to the row.
 */
export function timerSchedule(input: {
  service: HostAppsSystemdObservation;
  timer: HostAppsTimerObservation;
  capturedAt: string;
  uptimeSeconds: number | null;
}): HostAppSchedule {
  return {
    timer: input.timer.timer,
    armed: input.timer.loadState === 'loaded' && input.timer.activeState === 'active',
    nextRunAt: nextRunAt(input.timer, input.capturedAt, input.uptimeSeconds),
    running: ['activating', 'active', 'deactivating'].includes(input.service.activeState),
    lastRun: null,
  };
}

/** What a scheduled role's row says of its runs, from its service, its timer and its records. */
export async function readHostAppSchedule(input: {
  stateRoot: string;
  service: HostAppsSystemdObservation;
  timer: HostAppsTimerObservation;
  capturedAt: string;
  uptimeSeconds: number | null;
}): Promise<HostAppSchedule> {
  const runs = await readScheduledRuns(input.stateRoot, input.service.unit);
  const finished = runs.finished;
  const startedAtMs = finished?.startedAtMs ?? null;
  return {
    ...timerSchedule(input),
    lastRun: finished
      ? {
          invocationId: finished.invocationId,
          startedAt: startedAtMs === null ? null : new Date(startedAtMs).toISOString(),
          finishedAt: new Date(finished.finishedAtMs).toISOString(),
          durationMs:
            startedAtMs === null
              ? null
              : Math.max(0, finished.finishedAtMs - startedAtMs),
          result: finished.result,
          exitCode: finished.exitCode,
          exitStatus: finished.exitStatus,
        }
      : null,
  };
}

/**
 * The state of a scheduled role: running while a run is going; `failed`, with systemd's verdict,
 * when its last run failed; `stopped` while its timer is not armed; `scheduled` otherwise. A run
 * that failed stays the row's state until a later run succeeds, as a fallen role's would.
 */
export function scheduledState(
  timer: HostAppsTimerObservation,
  schedule: HostAppSchedule,
): Pick<HostAppRow, 'state' | 'incident'> {
  if (timer.loadState === 'not-found')
    return { state: 'missing', incident: 'timer-missing' };
  if (schedule.running) return { state: 'running', incident: null };
  const last = schedule.lastRun;
  if (last && last.result !== 'success')
    return {
      state: 'failed',
      incident: `scheduled-run-${last.result}/${last.exitCode}/${last.exitStatus}`,
    };
  if (!schedule.armed) return { state: 'stopped', incident: 'timer-not-armed' };
  return { state: 'scheduled', incident: null };
}

/**
 * The row of a stand's scheduled role reads its timer, as a release's does: armed between runs,
 * stopped after `down`, missing when its file is gone. Without a timer reader it is not judged.
 */
export async function scheduledDevStandRow(input: {
  row: HostAppRow;
  timer: string;
  driver: HostAppsDriver;
  observation: HostAppsSystemdObservation;
  options: HostAppsReadOptions;
  readUptimeOnce: () => Promise<number>;
  capturedAt: string;
}): Promise<HostAppRow | null> {
  if (!input.driver.observeTimer) return null;
  const timer = await input.driver.observeTimer(input.timer, input.options);
  // tolerates: an unreadable uptime leaves an interval timer's next instant unknown (`nextRunAt: null`), as a release row does.
  const uptimeSeconds = await input.readUptimeOnce().catch(() => null);
  const schedule = timerSchedule({
    service: input.observation,
    timer,
    capturedAt: input.capturedAt,
    uptimeSeconds,
  });
  return { ...input.row, ...scheduledState(timer, schedule), schedule };
}

/** The row of a scheduled role from the row its service reads as, with its timer and runs. */
export async function scheduledRow(
  row: HostAppRow,
  input: {
    runtimeRoot: string;
    service: HostAppsSystemdObservation;
    timer: HostAppsTimerObservation;
    capturedAt: string;
    uptimeSeconds: number | null;
  },
): Promise<HostAppRow> {
  const schedule = await readHostAppSchedule({
    stateRoot: path.join(input.runtimeRoot, 'state'),
    ...input,
  });
  return { ...row, ...scheduledState(input.timer, schedule), schedule };
}
