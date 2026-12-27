import { processStopWaves } from '../process/process-stop-order.ts';
import { devStandLaunchdPlistFilename } from '../supervisor/launchd-managed-plist.ts';
import {
  type DevStandDeclaration,
  type DevStandRole,
  resolveDevStandRoleUnit,
} from './contract.ts';
import {
  assertSupportedHost,
  type DevStandHostDriver,
  type DevStandSystemdUnitSnapshot,
} from './host-driver.ts';
import { inspectLaunchdRoleSnapshots } from './launchd-observe.ts';
import { resolveLaunchdDomain } from './launchd-plan.ts';
import {
  filterDevStandForPlatform,
  narrowDevStandDeclarationRoles,
  selectDevStandRoleIdsForProfile,
} from './profile-selection.ts';
import {
  type DevStandDependencyCondition,
  dependencyCondition,
  dependencyRoleIds,
} from './role-dependencies.ts';
import {
  roleListeningPorts,
  strangerHoldsReadinessPort,
} from './role-listening-ports.ts';
import { devStandInstalledUnit } from './role-units.ts';

const READY_POLL_INTERVAL_MS = 500;
const READY_PROBE_TIMEOUT_MS = 2_000;

type RoleKind = 'service' | 'job' | 'scheduled';

function roleKind(role: DevStandRole): RoleKind {
  if (role.job !== undefined) return 'job';
  return role.schedule !== undefined ? 'scheduled' : 'service';
}

/** One role's answer to «is it ready», with what holds it when it is not. */
interface DevStandRoleReadiness {
  id: string;
  kind: RoleKind;
  unit: string;
  state: string;
  ready: boolean;
  /** Why the role is not ready; `null` when it is. */
  waitingOn: string | null;
}

/** Result of `readyDevStand`: the stand is ready when every selected role is. */
export interface DevStandReadyResult {
  id: string;
  ready: boolean;
  waitedMs: number;
  roles: DevStandRoleReadiness[];
}

async function roleReadiness(
  standId: string,
  role: DevStandRole,
  snapshot: DevStandSystemdUnitSnapshot | undefined,
  driver: DevStandHostDriver,
): Promise<DevStandRoleReadiness> {
  const kind = roleKind(role);
  const unit =
    driver.platform === 'darwin' && kind === 'scheduled'
      ? devStandLaunchdPlistFilename(resolveDevStandRoleUnit(standId, role))
      : devStandInstalledUnit(standId, role);
  const state = `${snapshot?.activeState ?? 'unknown'}/${snapshot?.subState ?? 'unknown'}`;
  const answer = (waitingOn: string | null): DevStandRoleReadiness => ({
    id: role.id,
    kind,
    unit,
    state,
    ready: waitingOn === null,
    waitingOn,
  });
  if (kind === 'job')
    return answer(
      snapshot?.activeState === 'active' && snapshot.subState === 'exited'
        ? null
        : `the job has not completed successfully (result ${snapshot?.result ?? 'unknown'})`,
    );
  if (snapshot?.activeState !== 'active')
    return answer(
      kind === 'scheduled' ? 'its timer is not armed' : 'its unit is not active',
    );
  if (kind === 'scheduled' || role.readiness === undefined) return answer(null);
  const probe = await driver.probeHttp(
    role.readiness.url,
    READY_PROBE_TIMEOUT_MS,
    role.readiness.headers,
  );
  if (probe.ok && (await strangerHoldsReadinessPort(role, snapshot, driver)))
    return answer(
      `${role.readiness.url} is answered by another program, not by the role`,
    );
  return answer(
    probe.ok
      ? null
      : `readiness ${role.readiness.url} answered ${probe.status ?? 'nothing'}`,
  );
}

/**
 * Whether the stand is ready: every selected role's unit is active, its readiness check (if it
 * declares one) answers, and every job has completed successfully. With `waitMs`, asks again
 * until it is or until the time is spent, and answers what still holds it then.
 */
export async function readyDevStand(input: {
  declaration: DevStandDeclaration;
  profile?: string;
  roles?: readonly string[];
  driver: DevStandHostDriver;
  waitMs?: number;
}): Promise<DevStandReadyResult> {
  const { driver } = input;
  assertSupportedHost(driver, 'ready');
  const declaration = filterDevStandForPlatform(input.declaration, driver.platform);
  const nowMs = () => (driver.now ?? (() => new Date()))().getTime();
  const sleep = driver.sleep ?? ((ms: number) => Bun.sleep(ms));
  const selected = selectDevStandRoleIdsForProfile({
    osDeclaration: declaration,
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
    ...(input.roles !== undefined ? { roles: input.roles } : {}),
  });
  const roles = declaration.roles.filter((role) => selected.includes(role.id));
  const launchdDomain =
    driver.platform === 'darwin' ? await resolveLaunchdDomain(driver) : null;
  const started = nowMs();
  const deadline = started + (input.waitMs ?? 0);
  for (;;) {
    const snapshotsByRole =
      launchdDomain !== null
        ? await inspectLaunchdRoleSnapshots({
            declaration,
            roles,
            domain: launchdDomain,
            driver,
            view: 'readiness',
          })
        : null;
    const snapshots =
      snapshotsByRole === null
        ? await driver.showUnits(
            roles.map((role) => devStandInstalledUnit(declaration.id, role)),
          )
        : null;
    const answers = await Promise.all(
      roles.map((role) =>
        roleReadiness(
          declaration.id,
          role,
          snapshotsByRole !== null
            ? snapshotsByRole.get(role.id)
            : snapshots?.get(devStandInstalledUnit(declaration.id, role)),
          driver,
        ),
      ),
    );
    const ready = answers.every((answer) => answer.ready);
    const remaining = deadline - nowMs();
    if (ready || remaining <= 0)
      return { id: declaration.id, ready, waitedMs: nowMs() - started, roles: answers };
    await sleep(Math.min(READY_POLL_INTERVAL_MS, remaining));
  }
}

/** Result of `portsDevStand`: the TCP ports each role's processes listen on now. */
export interface DevStandPortsResult {
  id: string;
  /** `ports` is `null` when the machine does not show them to this account. */
  roles: Array<{ id: string; unit: string; state: string; ports: number[] | null }>;
}

/** The listening TCP ports of each selected role, read from its cgroup (Linux) or process tree (macOS). */
export async function portsDevStand(input: {
  declaration: DevStandDeclaration;
  profile?: string;
  roles?: readonly string[];
  driver: DevStandHostDriver;
}): Promise<DevStandPortsResult> {
  const { driver } = input;
  assertSupportedHost(driver, 'ports');
  const declaration = filterDevStandForPlatform(input.declaration, driver.platform);
  const selected = selectDevStandRoleIdsForProfile({
    osDeclaration: declaration,
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
    ...(input.roles !== undefined ? { roles: input.roles } : {}),
  });
  const roles = declaration.roles.filter((role) => selected.includes(role.id));
  const units = roles.map((role) => resolveDevStandRoleUnit(declaration.id, role));
  const isDarwin = driver.platform === 'darwin';
  const snapshotsByRole = isDarwin
    ? await inspectLaunchdRoleSnapshots({
        declaration,
        roles,
        domain: await resolveLaunchdDomain(driver),
        driver,
        view: 'run',
      })
    : null;
  const snapshots = snapshotsByRole === null ? await driver.showUnits(units) : null;
  return {
    id: declaration.id,
    roles: await Promise.all(
      roles.map(async (role, index) => {
        const unit = units[index] ?? resolveDevStandRoleUnit(declaration.id, role);
        const snapshot =
          snapshotsByRole !== null ? snapshotsByRole.get(role.id) : snapshots?.get(unit);
        return {
          id: role.id,
          unit,
          state: `${snapshot?.activeState ?? 'unknown'}/${snapshot?.subState ?? 'unknown'}`,
          ports: await roleListeningPorts(snapshot, driver),
        };
      }),
    ),
  };
}

/** One role in the start graph, with when the supervisor saw it start and become active. */
interface DevStandGraphRole {
  id: string;
  kind: RoleKind;
  unit: string;
  dependsOn: Array<{ role: string; condition: DevStandDependencyCondition }>;
  /** Since the first role of the stand began to start, in ms; `null` when it has not. */
  startedAtMs: number | null;
  activeAtMs: number | null;
}

/** Result of `graphDevStand`. */
export interface DevStandGraphResult {
  id: string;
  /** Start levels, providers first. */
  order: string[][];
  roles: DevStandGraphRole[];
  /**
   * The chain that made the stand take as long as it did: from the role that became active
   * last, back through the dependency of each that became active last, to a role with none.
   */
  criticalChain: string[];
}

/** The roles, their conditions, their start order, and the chain that held the last one up. */
export async function graphDevStand(input: {
  declaration: DevStandDeclaration;
  profile?: string;
  driver: DevStandHostDriver;
}): Promise<DevStandGraphResult> {
  const { driver } = input;
  assertSupportedHost(driver, 'graph');
  const osDeclaration = filterDevStandForPlatform(input.declaration, driver.platform);
  const selectedIds = selectDevStandRoleIdsForProfile({
    osDeclaration,
    ...(input.profile !== undefined ? { profile: input.profile } : {}),
  });
  const declaration = narrowDevStandDeclarationRoles(osDeclaration, selectedIds);
  const roleById = new Map(declaration.roles.map((role) => [role.id, role]));
  const units = declaration.roles.map((role) =>
    resolveDevStandRoleUnit(declaration.id, role),
  );
  const snapshotsByRole =
    driver.platform === 'darwin'
      ? await inspectLaunchdRoleSnapshots({
          declaration,
          roles: declaration.roles,
          domain: await resolveLaunchdDomain(driver),
          driver,
          view: 'readiness',
        })
      : null;
  const snapshots = snapshotsByRole === null ? await driver.showUnits(units) : null;
  const snapshotFor = (role: DevStandRole, index: number) =>
    snapshotsByRole !== null
      ? snapshotsByRole.get(role.id)
      : snapshots?.get(units[index] ?? '');
  const begins = declaration.roles.flatMap((role, index) => {
    const at = snapshotFor(role, index)?.inactiveExitMonotonicUs;
    return at === undefined ? [] : [at];
  });
  const origin = begins.length === 0 ? null : Math.min(...begins);
  const since = (us: number | undefined) =>
    us === undefined || origin === null ? null : Math.round((us - origin) / 1_000);
  const roles = declaration.roles.map((role, index): DevStandGraphRole => {
    const snapshot = snapshotFor(role, index);
    return {
      id: role.id,
      kind: roleKind(role),
      unit: units[index] ?? resolveDevStandRoleUnit(declaration.id, role),
      dependsOn: (role.dependsOn ?? []).map((dependency) => {
        const target = roleById.get(dependency.role);
        return {
          role: dependency.role,
          condition:
            target === undefined ? 'healthy' : dependencyCondition(dependency, target),
        };
      }),
      startedAtMs: since(snapshot?.inactiveExitMonotonicUs),
      activeAtMs: since(snapshot?.activeEnterMonotonicUs),
    };
  });
  const graphById = new Map(roles.map((role) => [role.id, role]));
  const latest = (ids: readonly string[]) =>
    ids
      .map((id) => graphById.get(id))
      .filter((role): role is DevStandGraphRole => role?.activeAtMs != null)
      .sort((left, right) => (right.activeAtMs ?? 0) - (left.activeAtMs ?? 0))[0];
  const criticalChain: string[] = [];
  for (
    let current = latest(roles.map((role) => role.id));
    current !== undefined && !criticalChain.includes(current.id);
    current = latest(current.dependsOn.map((dependency) => dependency.role))
  )
    criticalChain.unshift(current.id);
  return {
    id: declaration.id,
    order: [
      ...processStopWaves(
        declaration.roles.map((role) => ({
          name: role.id,
          dependsOn: dependencyRoleIds(role),
        })),
        new Set(declaration.roles.map((role) => role.id)),
      ),
    ].reverse(),
    roles,
    criticalChain,
  };
}
