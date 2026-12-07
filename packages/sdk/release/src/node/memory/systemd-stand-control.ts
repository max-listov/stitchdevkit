import {
  type CommandOutcome,
  commandText,
  requireExitZero,
  runFiniteCommand,
} from '../../../../src/command.ts';
import {
  parseProperties,
  parsePropertyRecords,
  scalarProperty,
} from '../../foreign-text/systemctl.ts';

/** Supervisor that owns a development stand named in `release-memory.json`. */
export type ReleaseMemoryStandKind = 'pm2' | 'systemd';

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
   * excluding crash-looping `auto-restart` units.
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

/** Supervisor-agnostic control surface produced by `bindStandControl`. */
export interface BoundStandControl {
  online(names: readonly string[]): Promise<string[]>;
  stop(names: readonly string[]): Promise<void>;
  start(names: readonly string[]): Promise<void>;
  fallen(names: readonly string[]): Promise<string[] | null>;
  held(names?: readonly string[]): Promise<string[] | null>;
}

const ONLINE_ACTIVE_STATES = new Set(['active', 'activating', 'reloading']);

function isSystemdUnitOnline(state: SystemdUnitState): boolean {
  return ONLINE_ACTIVE_STATES.has(state.activeState) && state.subState !== 'auto-restart';
}

function isSystemdUnitFallen(state: SystemdUnitState): boolean {
  return (
    state.loadState === 'loaded' &&
    (state.activeState === 'failed' ||
      (state.activeState === 'activating' && state.subState === 'auto-restart'))
  );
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

async function eachUnitAtOnce(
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
      if (states === null) return [];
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
      await eachUnitAtOnce(units, async (unit) => {
        requireExitZero(await run(['stop', '--', unit]), `systemctl stop ${unit}`);
      });
    },
    async start(units) {
      if (units.length === 0) return;
      const states = await readSystemdUnitStates(units, run);
      await eachUnitAtOnce(units, async (unit) => {
        const state = states?.get(unit);
        if (state !== undefined && isSystemdUnitFallen(state)) {
          await run(['reset-failed', '--', unit]);
        }
        requireExitZero(await run(['start', '--', unit]), `systemctl start ${unit}`);
      });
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

function kindFor(
  name: string,
  standKinds: Readonly<Record<string, ReleaseMemoryStandKind>> | undefined,
): ReleaseMemoryStandKind {
  return standKinds?.[name] ?? 'pm2';
}

function partitionStandsByKind(
  names: readonly string[],
  standKinds: Readonly<Record<string, ReleaseMemoryStandKind>> | undefined,
): { pm2Names: string[]; systemdNames: string[] } {
  const pm2Names: string[] = [];
  const systemdNames: string[] = [];
  for (const name of names) {
    if (kindFor(name, standKinds) === 'systemd') systemdNames.push(name);
    else pm2Names.push(name);
  }
  return { pm2Names, systemdNames };
}

/**
 * Combine a PM2 controller and a systemd controller into one supervisor-routed control surface.
 * Partitions every operation by `standKinds?.[name] ?? 'pm2'` and strictly skips calling `pm2`
 * when the PM2 subset is empty and `systemd` when the systemd subset is empty.
 */
export function bindStandControl(input: {
  pm2: BoundStandControl;
  systemd: Pick<SystemdStandControl, 'online' | 'stop' | 'start' | 'fallen' | 'held'>;
  standKinds?: Readonly<Record<string, ReleaseMemoryStandKind>> | undefined;
}): BoundStandControl {
  const { pm2, systemd, standKinds } = input;
  return {
    async online(names) {
      if (names.length === 0) return [];
      const { pm2Names, systemdNames } = partitionStandsByKind(names, standKinds);
      const pm2Online = pm2Names.length > 0 ? await pm2.online(pm2Names) : [];
      const systemdOnline =
        systemdNames.length > 0 ? await systemd.online(systemdNames) : [];
      const onlineSet = new Set([...pm2Online, ...systemdOnline]);
      return names.filter((name) => onlineSet.has(name));
    },
    async stop(names) {
      if (names.length === 0) return;
      const { pm2Names, systemdNames } = partitionStandsByKind(names, standKinds);
      const tasks: Promise<void>[] = [];
      if (pm2Names.length > 0) tasks.push(pm2.stop(pm2Names));
      if (systemdNames.length > 0) tasks.push(systemd.stop(systemdNames));
      const outcomes = await Promise.allSettled(tasks);
      for (const outcome of outcomes)
        if (outcome.status === 'rejected') throw outcome.reason;
    },
    async start(names) {
      if (names.length === 0) return;
      const { pm2Names, systemdNames } = partitionStandsByKind(names, standKinds);
      const tasks: Promise<void>[] = [];
      if (pm2Names.length > 0) tasks.push(pm2.start(pm2Names));
      if (systemdNames.length > 0) tasks.push(systemd.start(systemdNames));
      const outcomes = await Promise.allSettled(tasks);
      for (const outcome of outcomes)
        if (outcome.status === 'rejected') throw outcome.reason;
    },
    async fallen(names) {
      if (names.length === 0) return [];
      const { pm2Names, systemdNames } = partitionStandsByKind(names, standKinds);
      const pm2Fallen = pm2Names.length > 0 ? await pm2.fallen(pm2Names) : [];
      const systemdFallen =
        systemdNames.length > 0 ? await systemd.fallen(systemdNames) : [];
      if (pm2Fallen === null || systemdFallen === null) return null;
      const fallenSet = new Set([...pm2Fallen, ...systemdFallen]);
      return names.filter((name) => fallenSet.has(name));
    },
    async held(names) {
      if (names === undefined) {
        if (standKinds === undefined) return await pm2.held();
        const declaredNames = Object.keys(standKinds);
        if (declaredNames.length === 0) return await pm2.held();
        const { pm2Names, systemdNames } = partitionStandsByKind(
          declaredNames,
          standKinds,
        );
        const pm2Held = pm2Names.length > 0 ? await pm2.held(pm2Names) : [];
        const systemdHeld =
          systemdNames.length > 0 ? await systemd.held(systemdNames) : [];
        if (
          (pm2Names.length > 0 && pm2Held === null && systemdNames.length === 0) ||
          (systemdNames.length > 0 && systemdHeld === null && pm2Names.length === 0) ||
          (pm2Held === null && systemdHeld === null)
        ) {
          return null;
        }
        return [
          ...(pm2Held === null ? pm2Names : pm2Held),
          ...(systemdHeld === null ? systemdNames : systemdHeld),
        ];
      }
      if (names.length === 0) return [];
      const { pm2Names, systemdNames } = partitionStandsByKind(names, standKinds);
      const pm2Held = pm2Names.length > 0 ? await pm2.held(pm2Names) : [];
      const systemdHeld = systemdNames.length > 0 ? await systemd.held(systemdNames) : [];
      if (
        (pm2Names.length > 0 && pm2Held === null && systemdNames.length === 0) ||
        (systemdNames.length > 0 && systemdHeld === null && pm2Names.length === 0) ||
        (pm2Held === null && systemdHeld === null)
      ) {
        return null;
      }
      const pm2HeldSet = new Set(pm2Held ?? pm2Names);
      const systemdHeldSet = new Set(systemdHeld ?? systemdNames);
      return names.filter((name) =>
        kindFor(name, standKinds) === 'systemd'
          ? systemdHeldSet.has(name)
          : pm2HeldSet.has(name),
      );
    },
  };
}
