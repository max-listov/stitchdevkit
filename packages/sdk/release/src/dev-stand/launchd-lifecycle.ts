import { isLaunchdStartingState } from 'stitchkit/service-host';
import { processStopWaves } from '../process/process-stop-order.ts';
import { runsEarlierLaunchdDefinition } from '../supervisor/launchd-loaded-definition.ts';
import { rotateLaunchdLogFile } from '../supervisor/launchd-log-rotation.ts';
import {
  loadAndStartLaunchdAgent,
  restartLaunchdAgent,
} from '../supervisor/launchd-managed-agent.ts';
import { waitForLaunchdStartSettlement } from '../supervisor/launchd-managed-inspect.ts';
import {
  type DevStandDeclaration,
  type DevStandRole,
  resolveDevStandRoleUnit,
} from './contract.ts';
import type { DevStandHostDriver } from './host-driver.ts';
import {
  computeLaunchdStopWavesOrRefuse,
  inspectLaunchdRoleActivity,
  launchdRoleGraphNodes,
  stopLaunchdWaves,
} from './launchd-down.ts';
import {
  assertLoadedPlistOwnedOrRefuse,
  inspectAgentChecked,
  runLaunchdJob,
} from './launchd-job.ts';
import { inspectLaunchdRoleSnapshot } from './launchd-observe.ts';
import {
  type DevStandLaunchdRolePaths,
  devStandLaunchdRolePaths,
  resolveLaunchdDomain,
  rethrowLaunchdRefusal,
} from './launchd-plan.ts';
import { assertSelectedLaunchdPlistsOwned } from './launchd-reconcile.ts';
import { recordLaunchdStart } from './launchd-start-baseline.ts';
import type { RestartDevStandResult, UpDevStandResult } from './lifecycle.ts';
import type { DownDevStandResult } from './lifecycle-down.ts';
import { waitForDevStandRoleReadiness } from './readiness.ts';
import type { ApplyDevStandResult } from './reconcile.ts';
import {
  type DevStandDependencyCondition,
  dependencyCondition,
} from './role-dependencies.ts';
import type { DevStandRolesStarted } from './start-roles.ts';

function launchdStartLevels(
  declaration: DevStandDeclaration,
  selected: ReadonlySet<string>,
): string[][] {
  return [
    ...processStopWaves(
      launchdRoleGraphNodes(declaration),
      new Set(declaration.roles.map((role) => role.id)),
    ),
  ]
    .reverse()
    .map((wave) => wave.filter((roleId) => selected.has(roleId)))
    .filter((wave) => wave.length > 0);
}

async function bringLaunchdRole(input: {
  readonly domain: string;
  readonly role: DevStandRole;
  readonly paths: DevStandLaunchdRolePaths;
  readonly driver: DevStandHostDriver;
  readonly mode: 'up' | 'restart';
  readonly drifted: boolean;
  readonly completedJobs: string[];
  readonly restartedUnits: string[];
}): Promise<void> {
  const { domain, role, paths, driver, mode } = input;
  /* A plist rewritten when another role was started is in place and not in effect: this role loads it. */
  const drifted =
    input.drifted ||
    (await runsEarlierLaunchdDefinition({
      stateRoot: driver.stateRoot,
      label: paths.label,
      plistPath: paths.plistPath,
      loaded: await inspectAgentChecked(domain, paths, driver),
    }));
  const shouldReload = mode === 'restart' || drifted;

  if (paths.kind === 'job') {
    await runLaunchdJob({ domain, role, paths, driver, restart: shouldReload });
    input.completedJobs.push(role.id);
    if (shouldReload) input.restartedUnits.push(paths.unit);
    return;
  }

  if (paths.kind === 'scheduled') {
    if (!shouldReload) {
      const existing = await inspectAgentChecked(domain, paths, driver);
      if (
        existing.loaded &&
        existing.jobState !== 'spawn failed' &&
        (existing.lastTerminatingSignal ?? null) === null &&
        (existing.lastExitCode === null || existing.lastExitCode === 0)
      ) {
        assertLoadedPlistOwnedOrRefuse(domain, paths, existing);
        return;
      }
    }
    try {
      await loadAndStartLaunchdAgent({
        stateRoot: driver.stateRoot,
        domain,
        label: paths.label,
        plistPath: paths.plistPath,
        stopTimeoutMs: role.stopTimeoutMs,
        runLaunchctl: driver.runLaunchctl,
        ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
        startNow: false,
        disableAtBoot: role.boot === 'manual',
      });
    } catch (error) {
      rethrowLaunchdRefusal(error);
    }
    await recordLaunchdStart(driver.stateRoot, paths.unit, null);
    if (shouldReload) input.restartedUnits.push(paths.unit);
    return;
  }

  if (paths.kind === 'service') {
    // tolerates: best-effort macOS dev-stand log rotation before start/restart must never block launch.
    await rotateLaunchdLogFile(paths.logPath).catch(() => undefined);
  }
  if (mode === 'restart' && !drifted) {
    try {
      const restarted = await restartLaunchdAgent({
        stateRoot: driver.stateRoot,
        domain,
        label: paths.label,
        plistPath: paths.plistPath,
        runLaunchctl: driver.runLaunchctl,
        ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
        disableAtBoot: role.boot === 'manual',
      });
      await waitForLaunchdStartSettlement({
        domain,
        label: paths.label,
        mode: restarted.mode === 'kickstarted' ? 'kickstart' : 'bootstrap',
        previousPid: restarted.previousPid ?? null,
        previousRuns: restarted.previousRuns ?? null,
        runLaunchctl: driver.runLaunchctl,
        readProcessMetrics: driver.readLaunchdProcessMetrics,
        ...(driver.now !== undefined ? { now: driver.now } : {}),
        ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
        timeoutMs: Math.min(Math.max(5_000, role.stopTimeoutMs + 2_000), 30_000),
      });
      /* A kickstart keeps launchd counting spawns; the restarts are the ones after this start. */
      const started =
        restarted.mode === 'kickstarted'
          ? ((await inspectAgentChecked(domain, paths, driver)).runs ?? null)
          : null;
      await recordLaunchdStart(driver.stateRoot, paths.unit, started);
    } catch (error) {
      rethrowLaunchdRefusal(error);
    }
    input.restartedUnits.push(paths.unit);
    return;
  }

  if (!shouldReload) {
    const existing = await inspectAgentChecked(domain, paths, driver);
    if (
      existing.loaded &&
      (existing.state === 'running' || isLaunchdStartingState(existing.state))
    ) {
      assertLoadedPlistOwnedOrRefuse(domain, paths, existing);
      return;
    }
  }

  try {
    /*
     * Auto-boot plists set RunAtLoad=true so bootstrap starts once without double-kickstart races;
     * manual-boot plists set RunAtLoad=false and need explicit kickstart plus launchctl disable
     * so KeepAlive never respawns them automatically on login.
     */
    await loadAndStartLaunchdAgent({
      stateRoot: driver.stateRoot,
      domain,
      label: paths.label,
      plistPath: paths.plistPath,
      stopTimeoutMs: role.stopTimeoutMs,
      runLaunchctl: driver.runLaunchctl,
      ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
      startNow: role.boot === 'manual',
      disableAtBoot: role.boot === 'manual',
    });
    await waitForLaunchdStartSettlement({
      domain,
      label: paths.label,
      mode: 'bootstrap',
      runLaunchctl: driver.runLaunchctl,
      readProcessMetrics: driver.readLaunchdProcessMetrics,
      ...(driver.now !== undefined ? { now: driver.now } : {}),
      ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
    });
  } catch (error) {
    rethrowLaunchdRefusal(error);
  }
  await recordLaunchdStart(driver.stateRoot, paths.unit, null);
  if (shouldReload) input.restartedUnits.push(paths.unit);
}

async function executeLaunchdStartGraph(input: {
  readonly declaration: DevStandDeclaration;
  readonly selectedIds: readonly string[];
  readonly domain: string;
  readonly driver: DevStandHostDriver;
  readonly driftedUnits: ReadonlySet<string>;
  readonly mode: 'up' | 'restart';
}): Promise<DevStandRolesStarted> {
  const { declaration, domain, driver, driftedUnits, mode } = input;
  const selected = new Set(input.selectedIds);
  const roleById = new Map(declaration.roles.map((role) => [role.id, role]));
  const readyRoles: string[] = [];
  const completedJobs: string[] = [];
  const restartedUnits: string[] = [];
  const started = new Map<string, Promise<void>>();
  const healthy = new Map<string, Promise<void>>();

  const reached = (
    roleId: string,
    condition: DevStandDependencyCondition,
  ): Promise<void> => {
    bring(roleId);
    const promise = (condition === 'started' ? started : healthy).get(roleId);
    return promise ?? Promise.resolve();
  };

  function bring(roleId: string): void {
    if (started.has(roleId)) return;
    const role = roleById.get(roleId);
    if (role === undefined) return;
    const paths = devStandLaunchdRolePaths(declaration.id, role, driver);
    const dependencies = (role.dependsOn ?? []).filter((dependency) =>
      selected.has(dependency.role),
    );
    const begun = Promise.all(
      dependencies.map((dependency) => {
        const target = roleById.get(dependency.role);
        return target === undefined
          ? Promise.resolve()
          : reached(dependency.role, dependencyCondition(dependency, target));
      }),
    ).then(async () => {
      await bringLaunchdRole({
        domain,
        role,
        paths,
        driver,
        mode,
        drifted: driftedUnits.has(paths.unit),
        completedJobs,
        restartedUnits,
      });
    });
    started.set(roleId, begun);
    healthy.set(
      roleId,
      begun.then(async () => {
        if (paths.kind === 'job' || paths.kind === 'scheduled') return;
        await waitForDevStandRoleReadiness(role, paths.unit, driver, async () => {
          const inspected = await inspectLaunchdRoleSnapshot({
            declarationId: declaration.id,
            role,
            domain,
            driver,
            plistExists: true,
          });
          return inspected.runSnapshot;
        });
        readyRoles.push(role.id);
      }),
    );
  }

  for (const roleId of input.selectedIds) bring(roleId);
  const settled = await Promise.allSettled([...healthy.values()]);
  for (const outcome of settled) {
    if (outcome.status === 'rejected') throw outcome.reason;
  }
  await driver.retirePreviousBundle();

  return {
    startedWaves: launchdStartLevels(declaration, selected).map((wave) =>
      wave.flatMap((roleId) => {
        const role = roleById.get(roleId);
        return role === undefined ? [] : [resolveDevStandRoleUnit(declaration.id, role)];
      }),
    ),
    readyRoles,
    completedJobs,
    restartedUnits,
  };
}

/** Start selected DEV stand roles on macOS in dependency-condition order via `launchd`. */
export async function startLaunchdDevStandRoles(input: {
  readonly declaration: DevStandDeclaration;
  readonly selectedIds: readonly string[];
  readonly driver: DevStandHostDriver;
  readonly restartUnits?: ReadonlySet<string>;
}): Promise<DevStandRolesStarted> {
  const domain = await resolveLaunchdDomain(input.driver);
  return await executeLaunchdStartGraph({
    declaration: input.declaration,
    selectedIds: input.selectedIds,
    domain,
    driver: input.driver,
    driftedUnits: input.restartUnits ?? new Set<string>(),
    mode: 'up',
  });
}

/**
 * Restart selected DEV stand roles on macOS: preflights ownership and stop-dependency safety,
 * reconciles drifted plists, restarts an isolated unchanged loaded service via `kickstart -k`,
 * or stops selected roles in reverse wave order before starting them in forward wave order.
 */
export async function restartLaunchdDevStand(input: {
  readonly declaration: DevStandDeclaration;
  readonly canonicalRepoRoot: string;
  readonly selectedIds: readonly string[];
  readonly driver: DevStandHostDriver;
  readonly reconcile: () => Promise<ApplyDevStandResult | null>;
  readonly warnings: readonly string[];
}): Promise<RestartDevStandResult> {
  const { declaration, selectedIds, driver } = input;
  const selectedSet = new Set(selectedIds);
  const roleById = new Map(declaration.roles.map((role) => [role.id, role]));
  const domain = await resolveLaunchdDomain(driver);

  await assertSelectedLaunchdPlistsOwned({
    declaration,
    selectedIds,
    roleById,
    canonicalRepoRoot: input.canonicalRepoRoot,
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

  const applied = await input.reconcile();
  const driftedUnits = new Set(
    (applied?.units ?? []).flatMap((entry) =>
      (entry.action === 'updated' || entry.action === 'created') &&
      selectedSet.has(entry.roleId)
        ? [entry.unit]
        : [],
    ),
  );

  const onlyRole =
    stopWaves.length === 1 && selectedIds.length === 1
      ? roleById.get(selectedIds[0] ?? '')
      : undefined;
  const onlyPaths =
    onlyRole !== undefined
      ? devStandLaunchdRolePaths(declaration.id, onlyRole, driver)
      : null;
  const canKickstartInPlace =
    onlyPaths !== null &&
    onlyPaths.kind === 'service' &&
    !driftedUnits.has(onlyPaths.unit) &&
    loadedRoleIds.has(onlyPaths.roleId);

  let stoppedWaves: string[][];
  let alreadyStoppedUnits: string[];
  let started: DevStandRolesStarted;

  if (canKickstartInPlace && onlyPaths !== null) {
    started = await executeLaunchdStartGraph({
      declaration,
      selectedIds,
      domain,
      driver,
      driftedUnits,
      mode: 'restart',
    });
    stoppedWaves = [[onlyPaths.unit]];
    alreadyStoppedUnits = [];
  } else {
    const stopped = await stopLaunchdWaves({
      declaration,
      roleById,
      stopWaves,
      loadedRoleIds,
      domain,
      driver,
    });
    stoppedWaves = stopped.stoppedWaves;
    alreadyStoppedUnits = stopped.alreadyStoppedUnits;
    const selectedUnits = new Set(
      selectedIds.flatMap((roleId) => {
        const role = roleById.get(roleId);
        return role === undefined ? [] : [resolveDevStandRoleUnit(declaration.id, role)];
      }),
    );
    started = await executeLaunchdStartGraph({
      declaration,
      selectedIds,
      domain,
      driver,
      driftedUnits: selectedUnits,
      mode: 'up',
    });
  }

  const warnings: string[] = [
    ...(applied !== null ? applied.warnings : []),
    ...input.warnings,
  ];
  const down: DownDevStandResult = {
    id: declaration.id,
    stoppedWaves,
    alreadyStoppedUnits,
    offAtBoot: [],
  };
  const up: UpDevStandResult = {
    id: declaration.id,
    applied,
    ...started,
    warnings,
  };
  return { id: declaration.id, down, up };
}
