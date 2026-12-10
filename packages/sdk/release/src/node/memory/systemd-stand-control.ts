import {
  type CommandOutcome,
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../../../../src/command.ts';
import {
  isSystemdUnitFallen,
  startSystemdUnit,
} from '../../adapters/systemd-unit-start.ts';
import {
  parseProperties,
  parsePropertyRecords,
  scalarProperty,
} from '../../foreign-text/systemctl.ts';
import { systemdUnitAwaitsRestart } from '../../supervisor/systemd-unit-lifecycle.ts';
import { StandStateUnreadableError } from './stand-state-unreadable.ts';

/** Supervisor that owns a development stand named in `release-memory.json`. */
export type ReleaseMemoryStandKind = 'systemd';

/** Subset of `systemctl show` properties needed to manage pausable systemd service stands. */
export interface SystemdUnitState {
  loadState: string;
  activeState: string;
  subState: string;
}

/** Injectable runner for `systemctl` commands (used by tests to simulate unit and slice states). */
export type SystemdCommandRunner = (args: readonly string[]) => Promise<CommandOutcome>;

/** Control surface for pausing, restoring, and judging systemd `.service` stands. */
export interface SystemdStandControl {
  /**
   * The units among `units` that systemd currently runs (`active`, `activating`, or `reloading`),
   * excluding crash-looping `auto-restart` units. Throws `StandStateUnreadableError` when systemd
   * cannot be read: an unread unit is not a stopped one.
   */
  online(units: readonly string[]): Promise<string[]>;
  stop(units: readonly string[]): Promise<void>;
  start(units: readonly string[]): Promise<void>;
  /**
   * The loaded units among `units` that systemd marked `failed` or stuck in `activating/auto-restart`;
   * `null` when systemd cannot be read.
   */
  fallen(units: readonly string[]): Promise<string[] | null>;
  /** The units among `units` with `LoadState=loaded`; `null` when systemd cannot be read. */
  held(units?: readonly string[]): Promise<string[] | null>;
  /** Loaded `.service` units currently assigned to `slice`; `null` when systemd cannot be read. */
  sliceServices(slice: string): Promise<string[] | null>;
}

const ONLINE_ACTIVE_STATES = new Set(['active', 'activating', 'reloading']);

function isSystemdUnitOnline(state: SystemdUnitState): boolean {
  return ONLINE_ACTIVE_STATES.has(state.activeState) && !systemdUnitAwaitsRestart(state);
}

async function runSystemctl(args: readonly string[]): Promise<CommandOutcome> {
  return await runFiniteCommand({
    argv: ['systemctl', ...args],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 8 * 1024 * 1024 } },
    timeoutMs: 60_000,
  });
}

/**
 * One supervisor call per stand, all at once, every one awaited; a failure is reported after
 * the others have ended, so none is left half asked.
 */
export async function eachStandAtOnce(
  units: readonly string[],
  one: (unit: string) => Promise<void>,
): Promise<void> {
  const outcomes = await Promise.allSettled(units.map((unit) => one(unit)));
  for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
}

/**
 * Inspect `LoadState`, `ActiveState`, and `SubState` for each requested systemd unit in one call.
 * Uses positional matching against `requested`; returns `null` (fail closed) whenever `systemctl`
 * fails, is unavailable, or returns a different record count or incomplete properties.
 */
export async function readSystemdUnitStates(
  units: readonly string[],
  run: SystemdCommandRunner = runSystemctl,
): Promise<ReadonlyMap<string, SystemdUnitState> | null> {
  const requested = [...new Set(units)];
  if (requested.length === 0) return new Map();
  let stdout: string;
  try {
    const outcome = await run([
      'show',
      '--no-pager',
      '--property=Id,LoadState,ActiveState,SubState',
      '--',
      ...requested,
    ]);
    if (outcome.exitCode !== 0) return null;
    stdout = commandText(outcome, 'stdout', { trim: false });
  } catch {
    // tolerates: missing systemctl binary, unreachable systemd daemon, or malformed stdout makes unit state unreadable so callers fail closed with null.
    return null;
  }
  const records = parsePropertyRecords(stdout);
  if (records.length !== requested.length) return null;
  const states = new Map<string, SystemdUnitState>();
  for (let index = 0; index < requested.length; index += 1) {
    const unit = requested[index];
    const record = records[index];
    if (unit === undefined || record === undefined) return null;
    const loadState = scalarProperty(record, 'LoadState');
    const activeState = scalarProperty(record, 'ActiveState');
    const subState = scalarProperty(record, 'SubState');
    if (loadState === undefined || activeState === undefined || subState === undefined) {
      return null;
    }
    states.set(unit, { loadState, activeState, subState });
  }
  return states;
}

/**
 * Read loaded `.service` units assigned to `slice` via `systemctl show --property=SliceOf`.
 * Filters out non-service units (`.scope`, `.socket`, `.mount`, `.slice`) and unloaded units;
 * returns `null` whenever systemd cannot be read.
 */
export async function readSystemdSliceServices(
  slice: string,
  run: SystemdCommandRunner = runSystemctl,
): Promise<string[] | null> {
  let stdout: string;
  try {
    const outcome = await run(['show', '--no-pager', '--property=SliceOf', '--', slice]);
    if (outcome.exitCode !== 0) return null;
    stdout = commandText(outcome, 'stdout', { trim: false });
  } catch {
    // tolerates: missing systemctl binary, unreachable systemd daemon, or malformed stdout makes slice inventory unreadable so callers fail closed with null.
    return null;
  }
  const properties = parseProperties(stdout);
  const raw = scalarProperty(properties, 'SliceOf');
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  const services = [
    ...new Set(trimmed.split(/\s+/).filter((token) => token.endsWith('.service'))),
  ];
  if (services.length === 0) return [];
  const states = await readSystemdUnitStates(services, run);
  if (states === null) return null;
  return services.filter((unit) => states.get(unit)?.loadState === 'loaded');
}

/** Build a `SystemdStandControl` backed by `run` (defaults to host `systemctl`). */
export function createSystemdStandControl(
  run: SystemdCommandRunner = runSystemctl,
): SystemdStandControl {
  return {
    async online(units) {
      if (units.length === 0) return [];
      const states = await readSystemdUnitStates(units, run);
      if (states === null)
        throw new StandStateUnreadableError({
          supervisor: 'systemd',
          stands: units,
          reason: 'systemctl show gave no readable unit state',
        });
      return units.filter((unit) => {
        const state = states.get(unit);
        return state !== undefined && isSystemdUnitOnline(state);
      });
    },
    async fallen(units) {
      if (units.length === 0) return [];
      const states = await readSystemdUnitStates(units, run);
      if (states === null) return null;
      return units.filter((unit) => {
        const state = states.get(unit);
        return state !== undefined && isSystemdUnitFallen(state);
      });
    },
    async held(units) {
      if (units === undefined || units.length === 0) return [];
      const states = await readSystemdUnitStates(units, run);
      if (states === null) return null;
      return units.filter((unit) => states.get(unit)?.loadState === 'loaded');
    },
    async stop(units) {
      if (units.length === 0) return;
      await eachStandAtOnce(units, async (unit) => {
        requireExitZero(await run(['stop', '--', unit]), `systemctl stop ${unit}`);
      });
    },
    async start(units) {
      if (units.length === 0) return;
      await eachStandAtOnce(units, (unit) =>
        startSystemdUnit(unit, {
          async query(args) {
            const outcome = await run(args);
            if (outcome.exitCode !== 0)
              throw new Error(`systemctl ${args.join(' ')} exited ${outcome.exitCode}`);
            return commandText(outcome, 'stdout', { trim: false });
          },
          async run(args) {
            requireExitZero(await run(args), `systemctl ${args.join(' ')}`);
          },
        }),
      );
    },
    async sliceServices(slice) {
      return await readSystemdSliceServices(slice, run);
    },
  };
}

/** Default host systemd stand controller. */
export const systemSystemd: SystemdStandControl = createSystemdStandControl();

/** Adapt a `SystemdStandControl` into the probe surface expected by `releaseMemoryListDrift`. */
export function systemdDriftProbe(
  control: Pick<SystemdStandControl, 'held' | 'sliceServices'>,
): {
  inspectUnits(
    units: readonly string[],
  ): Promise<ReadonlyMap<string, SystemdUnitState> | null>;
  sliceServices(slice: string): Promise<string[] | null>;
} {
  return {
    async inspectUnits(units) {
      if (units.length === 0) return new Map();
      const held = await control.held(units);
      if (held === null) return null;
      const heldSet = new Set(held);
      const states = new Map<string, SystemdUnitState>();
      for (const unit of units) {
        states.set(unit, {
          loadState: heldSet.has(unit) ? 'loaded' : 'not-found',
          activeState: 'unknown',
          subState: 'unknown',
        });
      }
      return states;
    },
    sliceServices: (slice) => control.sliceServices(slice),
  };
}
