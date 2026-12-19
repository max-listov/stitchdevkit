import { commandText, runFiniteCommand } from '../../../src/command.ts';
import {
  parseProperties,
  parsePropertyRecords,
  scalarProperty,
} from '../foreign-text/systemctl.ts';
import { type Systemctl, TrafficSwitchInstallRefusal } from './node-systemctl.ts';

/**
 * The switch's service as systemd counts it: whether it has been falling since it was last
 * updated, started or the machine booted.
 *
 * systemd counts automatic restarts in `NRestarts`. Booting, an explicit `systemctl start` or
 * `systemctl restart`, and `systemctl reset-failed` set the count back to zero; a reload does not,
 * so a switch updated by handover would carry the restarts of the binary before it. The installer
 * therefore resets the count once an update held (`resetTrafficSwitchRestarts`), and the count is
 * then read as it is: every base it can have is one systemd itself resets, so no record of an
 * earlier count can outlive the count it was taken from.
 */

/** The service's main process as systemd sees it. */
interface TrafficSwitchServiceState {
  readonly activeState: string;
  readonly mainPid: number;
  readonly restarts: number;
}
export type TrafficSwitchServiceProbe = (
  unit: string,
) => Promise<TrafficSwitchServiceState>;

const COUNT = /^\d+$/;

/**
 * `systemctl show` of the service, read through the package's one reader of its output and run
 * through `command` (the host's runner unless named). Only properties every systemd the switch's
 * units run on (247 and later) prints in the same form; no `--timestamp=` choice is asked for.
 */
export function hostTrafficSwitchServiceProbe(
  command: typeof runFiniteCommand = runFiniteCommand,
): TrafficSwitchServiceProbe {
  return async (unit) => {
    const argv: [string, ...string[]] = [
      'systemctl',
      'show',
      '-p',
      'ActiveState',
      '-p',
      'MainPID',
      '-p',
      'NRestarts',
      unit,
    ];
    const outcome = await command({
      argv,
      cwd: '/',
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 64 * 1024 } },
      timeoutMs: 30_000,
    });
    const properties = parseProperties(commandText(outcome, 'stdout', { trim: true }));
    const activeState = scalarProperty(properties, 'ActiveState');
    const mainPid = scalarProperty(properties, 'MainPID');
    const restarts = scalarProperty(properties, 'NRestarts');
    if (
      outcome.exitCode !== 0 ||
      !activeState ||
      !mainPid ||
      !COUNT.test(mainPid) ||
      !restarts ||
      !COUNT.test(restarts)
    )
      throw new TrafficSwitchInstallRefusal(
        'traffic-switch-systemctl-failed',
        `${argv.join(' ')} exited ${outcome.exitCode ?? outcome.signal ?? 'without a code'} without ActiveState, MainPID and NRestarts: ${commandText(outcome, 'stderr', { trim: true }) || 'no words'}`,
        'Read systemctl status of the unit and apply again',
      );
    return {
      activeState,
      mainPid: Number(mainPid),
      restarts: Number(restarts),
    };
  };
}

/**
 * Inspect the switch's sockets and service in one `systemctl show` call instead of three separate
 * spawns (`is-active` twice plus `show`), returning `null` for any side systemd could not answer.
 */
export async function probeTrafficSwitchUnits(
  input: {
    sockets: readonly string[];
    service: string | null;
  },
  command: typeof runFiniteCommand = runFiniteCommand,
): Promise<{
  socketStates: (string | null)[];
  service: TrafficSwitchServiceState | null;
}> {
  const units = [...input.sockets, ...(input.service ? [input.service] : [])];
  if (units.length === 0) return { socketStates: [], service: null };
  const outcome = await command({
    argv: [
      'systemctl',
      'show',
      '-p',
      'Id',
      '-p',
      'ActiveState',
      '-p',
      'MainPID',
      '-p',
      'NRestarts',
      ...units,
    ],
    cwd: '/',
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 } },
    timeoutMs: 30_000,
    // tolerates: systemd absent or unreachable; callers mark systemd-unreadable from null states.
  }).catch(() => null);
  if (outcome === null || outcome.exitCode !== 0) {
    return { socketStates: input.sockets.map(() => null), service: null };
  }
  const byId = new Map<string, Map<string, string[]>>();
  for (const record of parsePropertyRecords(
    commandText(outcome, 'stdout', { trim: false }),
  )) {
    const id = scalarProperty(record, 'Id');
    if (id !== undefined && !byId.has(id)) byId.set(id, record);
  }
  const socketStates = input.sockets.map((socketUnit) => {
    const record = byId.get(socketUnit);
    const activeState = record ? scalarProperty(record, 'ActiveState') : undefined;
    return activeState ?? null;
  });
  let service: TrafficSwitchServiceState | null = null;
  if (input.service !== null) {
    const record = byId.get(input.service);
    const activeState = record ? scalarProperty(record, 'ActiveState') : undefined;
    const mainPid = record ? scalarProperty(record, 'MainPID') : undefined;
    const restarts = record ? scalarProperty(record, 'NRestarts') : undefined;
    if (
      activeState &&
      mainPid &&
      COUNT.test(mainPid) &&
      restarts &&
      COUNT.test(restarts)
    ) {
      service = {
        activeState,
        mainPid: Number(mainPid),
        restarts: Number(restarts),
      };
    }
  }
  return { socketStates, service };
}

/** Restarts from which a switch is reported as crash-looping. */
export const TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS = 3;

/**
 * Whether systemd restarted the switch `TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS` times or more since its
 * count was last set back: the last update that held, an explicit start or restart, a boot, or a
 * `systemctl reset-failed`. There is no window of time: a loop slower than any window is still a
 * loop, and a finding that comes and goes with the moment it is read is one nobody can act on. It
 * stays until one of those sets the count back, which is also how an operator clears it.
 */
export function trafficSwitchCrashLooping(state: TrafficSwitchServiceState): boolean {
  return state.restarts >= TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS;
}

/**
 * Set the service's restart count back to zero once an update held, so the count says how often
 * the binary it runs now fell. A count that cannot be reset is said in the refusal and left as it
 * is: it then also holds the falls of the binary before, which reads as more falling, never less.
 */
export async function resetTrafficSwitchRestarts(
  systemctl: Systemctl,
  service: string,
): Promise<TrafficSwitchInstallRefusal | null> {
  try {
    await systemctl(['reset-failed', service]);
    return null;
  } catch (error) {
    if (error instanceof TrafficSwitchInstallRefusal) return error;
    throw error;
  }
}
