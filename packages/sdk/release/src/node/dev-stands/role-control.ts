import { commandText, runFiniteCommand } from '../../../../src/command.ts';
import { parsePropertyRecords, scalarProperty } from '../../foreign-text/systemctl.ts';
import type { HostAppsSystemdObservation } from '../../host-apps/driver-contract.ts';
import type {
  DevStandRoleDeclaration,
  DevStandRoleObservation,
  NodeDevStandDeclaration,
} from './contract.ts';
import { DevStandError } from './errors.ts';
import { startSystemdRoleUnit } from './systemd-role-start.ts';

export interface RoleControlOptions {
  systemctlCommand?: string;
  /** Live systemd observations already collected in this read pass; reused when no custom systemctl binary is named. */
  observedUnits?: ReadonlyMap<string, HostAppsSystemdObservation>;
}

function parseSystemdProperties(stdout: string): Map<string, string> {
  const properties = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0) properties.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
  }
  return properties;
}

function unknownRole(role: DevStandRoleDeclaration): {
  observation: DevStandRoleObservation;
  activeState: string;
} {
  return {
    activeState: '',
    observation: {
      id: role.id,
      kind: 'systemd',
      status: 'unknown',
      pid: null,
      unit: role.unit,
      processName: null,
    },
  };
}

const ROLE_PROPERTIES = '--property=Id,LoadState,ActiveState,MainPID,TasksCurrent';

async function inspectSystemdRole(
  role: DevStandRoleDeclaration,
  options: RoleControlOptions,
): Promise<{ observation: DevStandRoleObservation; activeState: string }> {
  const systemctl = options.systemctlCommand ?? 'systemctl';
  try {
    const result = await runFiniteCommand({
      argv: [systemctl, 'show', role.unit, ROLE_PROPERTIES],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 16_384 } },
      timeoutMs: 10_000,
    });
    if (result.exitCode !== 0) return unknownRole(role);
    return roleFromProperties(
      role,
      parseSystemdProperties(commandText(result, 'stdout', { trim: true })),
    );
  } catch {
    return unknownRole(role);
  }
}

function roleFromProperties(
  role: DevStandRoleDeclaration,
  props: ReadonlyMap<string, string>,
): { observation: DevStandRoleObservation; activeState: string } {
  const activeState = props.get('ActiveState') ?? '';
  const parsedPid = Number(props.get('MainPID') ?? '');
  const pid = Number.isSafeInteger(parsedPid) && parsedPid > 0 ? parsedPid : null;
  const tasksRaw = props.get('TasksCurrent') ?? '';
  const tasks = /^\d+$/.test(tasksRaw) ? Number(tasksRaw) : 0;
  const running =
    activeState === 'active' ||
    activeState === 'reloading' ||
    activeState === 'activating' ||
    activeState === 'deactivating' ||
    tasks > 0;
  /*
   * `systemctl show` answers for a unit that does not exist as it does for a stopped one
   * (`ActiveState=inactive`), and says which only in `LoadState`. A unit the manager has not
   * loaded is a name nobody runs under: a misspelt declaration beside a living service.
   */
  const stopped =
    !running &&
    props.get('LoadState') === 'loaded' &&
    (activeState === 'inactive' || activeState === 'failed' || activeState === 'dead');
  return {
    activeState,
    observation: {
      id: role.id,
      kind: 'systemd',
      status: running ? 'running' : stopped ? 'stopped' : 'unknown',
      pid: running ? pid : null,
      unit: role.unit,
      processName: null,
    },
  };
}

/**
 * The properties of every unit named, from one `systemctl show`, keyed by the `Id` each record
 * states. A unit whose record does not name it (an alias answers under the unit it points at) is
 * absent from the map, and a refused batch is an empty map: the caller asks those one by one.
 */
async function showUnits(
  units: readonly string[],
  options: RoleControlOptions,
): Promise<Map<string, Map<string, string>>> {
  const byUnit = new Map<string, Map<string, string>>();
  try {
    const result = await runFiniteCommand({
      argv: [options.systemctlCommand ?? 'systemctl', 'show', ...units, ROLE_PROPERTIES],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: 16_384 + units.length * 512 } },
      timeoutMs: 10_000,
    });
    if (result.exitCode !== 0) return byUnit;
    for (const record of parsePropertyRecords(
      commandText(result, 'stdout', { trim: false }),
    )) {
      const id = scalarProperty(record, 'Id');
      if (id === undefined || !units.includes(id) || byUnit.has(id)) continue;
      const props = new Map<string, string>();
      for (const [name, values] of record) {
        if (values.length === 1 && values[0] !== undefined)
          props.set(name, values[0].trim());
      }
      byUnit.set(id, props);
    }
  } catch {
    // tolerates: a batch that cannot run is asked again unit by unit, which says what each one is.
  }
  return byUnit;
}

function roleFromSystemdObservation(
  role: DevStandRoleDeclaration,
  observed: HostAppsSystemdObservation,
): { observation: DevStandRoleObservation; activeState: string } {
  const { activeState } = observed;
  const pid = observed.pid !== null && observed.pid > 0 ? observed.pid : null;
  const tasks = observed.tasksCurrent ?? 0;
  const running =
    activeState === 'active' ||
    activeState === 'reloading' ||
    activeState === 'activating' ||
    activeState === 'deactivating' ||
    tasks > 0;
  const stopped =
    !running &&
    observed.loadState === 'loaded' &&
    (activeState === 'inactive' || activeState === 'failed' || activeState === 'dead');
  return {
    activeState,
    observation: {
      id: role.id,
      kind: 'systemd',
      status: running ? 'running' : stopped ? 'stopped' : 'unknown',
      pid: running ? pid : null,
      unit: role.unit,
      processName: null,
    },
  };
}

/**
 * Observes the systemd roles of several stands with one `systemctl show` for all their units: a
 * node with 28 stands spawned some forty processes per read when each role asked alone. A unit the
 * batch does not answer for by name is asked alone, so the answer is the one a lone call gives.
 */
export async function observeRolesOfStands(
  stands: readonly NodeDevStandDeclaration[],
  options: RoleControlOptions = {},
): Promise<Map<string, DevStandRoleObservation[]>> {
  const reusable =
    options.systemctlCommand === undefined ? options.observedUnits : undefined;
  const units = [
    ...new Set(stands.flatMap((stand) => stand.roles.map((role) => role.unit))),
  ];
  const missingUnits = reusable ? units.filter((unit) => !reusable.has(unit)) : units;
  const shown =
    missingUnits.length > 1 ? await showUnits(missingUnits, options) : new Map();
  const byStand = new Map<string, DevStandRoleObservation[]>();
  for (const stand of stands) {
    const results: DevStandRoleObservation[] = [];
    for (const role of stand.roles) {
      const reused = reusable?.get(role.unit);
      if (reused !== undefined) {
        results.push(roleFromSystemdObservation(role, reused).observation);
        continue;
      }
      const props = shown.get(role.unit);
      const observed = props
        ? roleFromProperties(role, props)
        : await inspectSystemdRole(role, options);
      results.push(observed.observation);
    }
    byStand.set(stand.id, results);
  }
  return byStand;
}

/** Observes all declared systemd roles of a dev stand. */
export async function observeStandRoles(
  stand: NodeDevStandDeclaration,
  options: RoleControlOptions = {},
): Promise<DevStandRoleObservation[]> {
  return (await observeRolesOfStands([stand], options)).get(stand.id) ?? [];
}

async function stopSystemdRole(
  role: DevStandRoleDeclaration,
  options: RoleControlOptions,
): Promise<void> {
  const before = await inspectSystemdRole(role, options);
  if (before.observation.status === 'unknown') {
    throw new DevStandError(
      'role-stop-failed',
      `unable to observe systemd unit ${role.unit}`,
    );
  }
  if (before.observation.status === 'stopped') return;
  const systemctl = options.systemctlCommand ?? 'systemctl';
  const result = await runFiniteCommand({
    argv: [systemctl, 'stop', role.unit],
    environment: 'ambient',
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 16_384 } },
    timeoutMs: role.stopTimeoutMs,
  });
  if (result.exitCode !== 0) {
    throw new DevStandError(
      'role-stop-failed',
      `systemctl stop ${role.unit} exited ${result.exitCode ?? 'signal'}`,
    );
  }
  const deadline = Date.now() + role.stopTimeoutMs;
  for (;;) {
    const state = await inspectSystemdRole(role, options);
    if (state.observation.status === 'stopped') return;
    if (Date.now() >= deadline) {
      throw new DevStandError(
        'role-quiescence-timeout',
        `systemd unit ${role.unit} did not reach stopped state`,
      );
    }
    await Bun.sleep(100);
  }
}

/** Stops every declared role of a stand and confirms full quiescence before returning. */
export async function stopStandRoles(
  stand: NodeDevStandDeclaration,
  options: RoleControlOptions = {},
): Promise<void> {
  for (const role of stand.roles) {
    await stopSystemdRole(role, options);
  }
}

async function startSystemdRole(
  role: DevStandRoleDeclaration,
  options: RoleControlOptions,
): Promise<void> {
  await startSystemdRoleUnit(role, options.systemctlCommand ?? 'systemctl');
  const deadline = Date.now() + role.startTimeoutMs;
  for (;;) {
    const observed = await inspectSystemdRole(role, options);
    if (observed.observation.status === 'running' && observed.activeState === 'active') {
      return;
    }
    if (Date.now() >= deadline) {
      throw new DevStandError(
        'role-start-failed',
        `systemd unit ${role.unit} did not reach active running state within ${role.startTimeoutMs}ms`,
      );
    }
    await Bun.sleep(100);
  }
}

/** Starts every declared role of a stand and confirms it reaches running state. */
export async function startStandRoles(
  stand: NodeDevStandDeclaration,
  options: RoleControlOptions = {},
): Promise<void> {
  for (const role of stand.roles) {
    await startSystemdRole(role, options);
  }
}

async function probeUrl(url: string, timeoutMs: number): Promise<boolean> {
  try {
    const response = await fetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ok = response.status >= 200 && response.status < 400;
    // tolerates: draining probe response body so HTTP keep-alive sockets release cleanly.
    await response.body?.cancel().catch(() => undefined);
    return ok;
  } catch {
    // tolerates: endpoint is still starting; caller retries until probe deadline expires.
    return false;
  }
}

/** Verifies all declared readiness and external URLs respond with HTTP 2xx/3xx within the deadline. */
export async function verifyStandReadinessAndRoutes(input: {
  readinessUrls: readonly string[];
  externalUrls: readonly string[];
  timeoutMs: number;
  intervalMs: number;
}): Promise<string[]> {
  const urls = [...new Set([...input.readinessUrls, ...input.externalUrls])];
  if (urls.length === 0) return [];
  const deadline = Date.now() + input.timeoutMs;
  for (const url of urls) {
    let ok = false;
    for (;;) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      if (await probeUrl(url, Math.min(5_000, remaining))) {
        ok = true;
        break;
      }
      if (Date.now() + input.intervalMs >= deadline) break;
      await Bun.sleep(input.intervalMs);
    }
    if (!ok) {
      throw new DevStandError(
        'readiness-failed',
        `stand endpoint did not become ready within ${input.timeoutMs}ms: ${url}`,
      );
    }
  }
  return urls;
}
