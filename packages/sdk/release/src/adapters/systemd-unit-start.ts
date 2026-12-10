import { parseProperties, scalarProperty } from '../foreign-text/systemctl.ts';
import { systemdUnitAwaitsRestart } from '../supervisor/systemd-unit-lifecycle.ts';

/** The three properties that say whether systemd still holds a unit's failure against it. */
export interface SystemdUnitProperties {
  loadState: string;
  activeState: string;
  subState: string;
}

/** The `systemctl` a start goes through: a question answered with its output, and a command. */
export interface SystemctlCalls {
  /** The standard output of a `systemctl` query; throws when systemd cannot be read. */
  query(args: readonly string[]): Promise<string>;
  /** Runs a `systemctl` command; throws when it fails. */
  run(args: readonly string[]): Promise<void>;
}

/**
 * Whether a loaded unit is down for good (`failed`) or crash-looping between restarts
 * (`activating/auto-restart`): systemd holds the failure against it until it is forgotten.
 */
export function isSystemdUnitFallen(state: SystemdUnitProperties): boolean {
  return (
    state.loadState === 'loaded' &&
    (state.activeState === 'failed' || systemdUnitAwaitsRestart(state))
  );
}

async function readUnitProperties(
  unit: string,
  systemctl: SystemctlCalls,
): Promise<SystemdUnitProperties | null> {
  let stdout: string;
  try {
    stdout = await systemctl.query([
      'show',
      '--no-pager',
      '--property=LoadState,ActiveState,SubState',
      '--',
      unit,
    ]);
  } catch {
    // tolerates: a unit whose state cannot be read is started as it is, and the start says what is wrong.
    return null;
  }
  const properties = parseProperties(stdout);
  const loadState = scalarProperty(properties, 'LoadState');
  const activeState = scalarProperty(properties, 'ActiveState');
  const subState = scalarProperty(properties, 'SubState');
  if (loadState === undefined || activeState === undefined || subState === undefined)
    return null;
  return { loadState, activeState, subState };
}

/**
 * The one way this package starts a unit it manages: a fallen unit's failure is forgotten
 * (`reset-failed`) before the start, any other unit is started as it is.
 *
 * A unit that crashed into its start limit refuses `systemctl start` until the limit's interval
 * ends, and neither `stop`, `daemon-reload` nor a new unit file lifts it (measured on systemd 259):
 * a release carrying the fix was refused for the whole window, and the memory pause could not
 * give back a stand that had fallen while it was paused. Both now start through here. A unit that
 * is running or stopped cleanly keeps its restart accounting.
 */
export async function startSystemdUnit(
  unit: string,
  systemctl: SystemctlCalls,
): Promise<void> {
  const state = await readUnitProperties(unit, systemctl);
  if (state !== null && isSystemdUnitFallen(state))
    await systemctl.run(['reset-failed', '--', unit]);
  try {
    await systemctl.run(['start', '--', unit]);
  } catch (error) {
    throw new Error(await describeFailedStart(unit, systemctl), { cause: error });
  }
}

/**
 * Why a start failed, in systemd's own words: `systemctl start` says only that the job failed and
 * points at the journal, and a release that fails says which unit and why.
 *
 * A unit that waits for a handshake and timed out is named for what it is: the process ran and
 * never said it was ready. Telling it apart from a crash is the point of the handshake.
 */
async function describeFailedStart(
  unit: string,
  systemctl: SystemctlCalls,
): Promise<string> {
  let fields: Map<string, string[]>;
  try {
    fields = parseProperties(
      await systemctl.query([
        'show',
        '--no-pager',
        '--property=Type,Result,TimeoutStartUSec,ExecMainStatus',
        '--',
        unit,
      ]),
    );
  } catch {
    // tolerates: the start already failed; a unit whose result cannot be read is reported without one.
    return `systemd-unit-start-failed: ${unit} did not start, and its result could not be read`;
  }
  const type = scalarProperty(fields, 'Type');
  const result = scalarProperty(fields, 'Result') ?? 'unknown';
  if ((type === 'notify' || type === 'notify-reload') && result === 'timeout') {
    const budget = scalarProperty(fields, 'TimeoutStartUSec') ?? 'its start timeout';
    return `systemd-readiness-not-reported: ${unit} did not send READY=1 within ${budget}; the process ran and never said it was ready`;
  }
  const status = scalarProperty(fields, 'ExecMainStatus');
  return `systemd-unit-start-failed: ${unit} did not start (Result=${result}${status && status !== '0' ? `, exit status ${status}` : ''})`;
}
