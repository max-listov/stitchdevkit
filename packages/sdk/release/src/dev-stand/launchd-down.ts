import { realpath } from 'node:fs/promises';
import { isLaunchdStartingState } from 'stitchkit/service-host';
import {
  ProcessStopOrderError,
  processStopWaves,
} from '../process/process-stop-order.ts';
import {
  requireLaunchctlZero,
  stopLaunchdAgent,
} from '../supervisor/launchd-managed-agent.ts';
import type { LaunchdAgentInspection } from '../supervisor/launchd-managed-inspect.ts';
import {
  type DevStandDeclaration,
  type DevStandRole,
  DevStandRunnerRefusal,
} from './contract.ts';
import type { DevStandHostDriver } from './host-driver.ts';
import { inspectAgentChecked } from './launchd-job.ts';
import {
  type DevStandLaunchdRolePaths,
  devStandLaunchdRolePaths,
  resolveLaunchdDomain,
  rethrowLaunchdRefusal,
} from './launchd-plan.ts';
import { assertSelectedLaunchdPlistsOwned } from './launchd-reconcile.ts';
import type { DownDevStandResult } from './lifecycle-down.ts';
import { dependencyRoleIds } from './role-dependencies.ts';

/** Build dependency-graph nodes for `processStopWaves` across a DEV stand declaration. */
export function launchdRoleGraphNodes(declaration: DevStandDeclaration) {
  return declaration.roles.map((role) => ({
    name: role.id,
    dependsOn: dependencyRoleIds(role),
  }));
}

function isLaunchdRoleActive(
  kind: DevStandLaunchdRolePaths['kind'],
  inspection: LaunchdAgentInspection,
): boolean {
  if (!inspection.loaded) return false;
  const signal = inspection.lastTerminatingSignal ?? null;
  if (kind === 'service') {
    return inspection.state === 'running' || isLaunchdStartingState(inspection.state);
  }
  if (kind === 'job') {
    return (
      inspection.state === 'running' ||
      isLaunchdStartingState(inspection.state) ||
      (inspection.jobState !== 'spawn failed' &&
        signal === null &&
        inspection.lastExitCode === 0)
    );
  }
  return (
    inspection.jobState !== 'spawn failed' &&
    signal === null &&
    (inspection.lastExitCode === null || inspection.lastExitCode === 0)
  );
}

/**
 * Inspect every declared role to separate loaded agents (which need `bootout`) from truly active
 * dependents (which guard `processStopWaves` without blocking on dead or failed services).
 */
export async function inspectLaunchdRoleActivity(
  declaration: DevStandDeclaration,
  domain: string,
  driver: DevStandHostDriver,
): Promise<{ loadedRoleIds: Set<string>; activeRoleIds: Set<string> }> {
  const inspections = await Promise.all(
    declaration.roles.map(async (role): Promise<[string, boolean, boolean]> => {
      const paths = devStandLaunchdRolePaths(declaration.id, role, driver);
      const inspected = await inspectAgentChecked(domain, paths, driver);
      return [role.id, inspected.loaded, isLaunchdRoleActive(paths.kind, inspected)];
    }),
  );
  const loadedRoleIds = new Set<string>();
  const activeRoleIds = new Set<string>();
  for (const [roleId, loaded, active] of inspections) {
    if (loaded) loadedRoleIds.add(roleId);
    if (active) activeRoleIds.add(roleId);
  }
  return { loadedRoleIds, activeRoleIds };
}

/** Compute reverse stop waves against active dependents or refuse with `dev-stand-dependency-refused`. */
export function computeLaunchdStopWavesOrRefuse(
  declaration: DevStandDeclaration,
  selectedIds: readonly string[],
  activeRoleIds: ReadonlySet<string>,
): string[][] {
  try {
    return processStopWaves(
      launchdRoleGraphNodes(declaration),
      new Set(selectedIds),
      activeRoleIds,
    );
  } catch (error) {
    if (error instanceof ProcessStopOrderError) {
      throw new DevStandRunnerRefusal(
        'dev-stand-dependency-refused',
        `cannot stop role(s) while active dependent remains running (${error.code}: ${error.processes.join(' -> ')})`,
        { cause: error },
      );
    }
    throw error;
  }
}

/** Stop every loaded role in `stopWaves` via `launchctl bootout`, leaving `.plist` files intact. */
export async function stopLaunchdWaves(input: {
  readonly declaration: DevStandDeclaration;
  readonly roleById: ReadonlyMap<string, DevStandRole>;
  readonly stopWaves: readonly string[][];
  readonly loadedRoleIds: ReadonlySet<string>;
  readonly domain: string;
  readonly driver: DevStandHostDriver;
}): Promise<{ stoppedWaves: string[][]; alreadyStoppedUnits: string[] }> {
  const stoppedWaves: string[][] = [];
  const alreadyStoppedUnits: string[] = [];
  for (const wave of input.stopWaves) {
    const waveStopped: string[] = [];
    for (const roleId of wave) {
      const role = input.roleById.get(roleId);
      if (role === undefined) continue;
      const paths = devStandLaunchdRolePaths(input.declaration.id, role, input.driver);
      if (!input.loadedRoleIds.has(roleId)) {
        alreadyStoppedUnits.push(paths.unit);
        continue;
      }
      try {
        await stopLaunchdAgent({
          domain: input.domain,
          label: paths.label,
          plistPath: paths.plistPath,
          stopTimeoutMs: role.stopTimeoutMs,
          runLaunchctl: input.driver.runLaunchctl,
          ...(input.driver.sleep !== undefined ? { sleep: input.driver.sleep } : {}),
        });
      } catch (error) {
        rethrowLaunchdRefusal(error);
      }
      waveStopped.push(paths.unit);
    }
    if (waveStopped.length > 0) stoppedWaves.push(waveStopped);
  }
  return { stoppedWaves, alreadyStoppedUnits };
}

/** Stop selected DEV stand roles on macOS in reverse dependency order, keeping `.plist` files on disk. */
export async function downLaunchdDevStand(input: {
  readonly declaration: DevStandDeclaration;
  readonly repoRoot: string;
  readonly selectedIds: readonly string[];
  readonly driver: DevStandHostDriver;
  readonly persist?: boolean;
}): Promise<DownDevStandResult> {
  const { declaration, selectedIds, driver } = input;
  const roleById = new Map(declaration.roles.map((role) => [role.id, role]));
  const canonicalRepoRoot = await realpath(input.repoRoot);
  const domain = await resolveLaunchdDomain(driver);

  await assertSelectedLaunchdPlistsOwned({
    declaration,
    selectedIds,
    roleById,
    canonicalRepoRoot,
    driver,
    domain,
  });

  const { loadedRoleIds, activeRoleIds } = await inspectLaunchdRoleActivity(
    declaration,
    domain,
    driver,
  );
  const stopWaves = computeLaunchdStopWavesOrRefuse(
    declaration,
    selectedIds,
    activeRoleIds,
  );
  const { stoppedWaves, alreadyStoppedUnits } = await stopLaunchdWaves({
    declaration,
    roleById,
    stopWaves,
    loadedRoleIds,
    domain,
    driver,
  });

  const offAtBoot: string[] = [];
  if (input.persist) {
    for (const roleId of selectedIds) {
      const role = roleById.get(roleId);
      if (role === undefined) continue;
      const paths = devStandLaunchdRolePaths(declaration.id, role, driver);
      const service = `${domain}/${paths.label}`;
      try {
        requireLaunchctlZero(
          await driver.runLaunchctl(['disable', service]),
          `launchctl disable ${service}`,
        );
      } catch (error) {
        rethrowLaunchdRefusal(error);
      }
      offAtBoot.push(paths.unit);
    }
  }

  return { id: declaration.id, stoppedWaves, alreadyStoppedUnits, offAtBoot };
}
