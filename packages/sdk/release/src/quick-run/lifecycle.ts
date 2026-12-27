import { rm, unlink } from 'node:fs/promises';
import { commandText } from '../../../src/command.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { startSystemdUnit } from '../adapters/systemd-unit-start.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
  isSystemdUnitActive,
} from '../dev-stand/host-driver.ts';
import type { DevStandBootPolicy } from '../dev-stand/platform-schemas.ts';
import {
  assertQuickRunBootPolicy,
  assertQuickRunEnvironment,
  assertQuickRunName,
  assertQuickRunProcessType,
  assertQuickRunProject,
  assertQuickRunReadinessUrl,
  assertQuickRunStopTimeoutMs,
  DEFAULT_QUICK_RUN_STOP_TIMEOUT_MS,
  deriveQuickRunName,
  normalizeQuickRunCommand,
  type QuickRunProcessType,
  QuickRunRefusal,
  type QuickRunRestartPolicy,
} from './contract.ts';
import {
  deleteQuickRunLaunchd,
  restartQuickRunLaunchd,
  startQuickRunLaunchd,
  stopQuickRunLaunchd,
} from './launchd.ts';
import { resolveQuickRunDefaults } from './node-defaults.ts';
import {
  buildQuickRunStatusEntry,
  loadOwnedQuickRunUnit,
  type QuickRunStatusEntry,
  queryUnitEnabledState,
  requireQuickRunSystemctlZero,
} from './observe.ts';
import {
  assertQuickRunRootForSystemUnitDir,
  assertQuickRunSupportedHost,
  resolveQuickRunCwd,
  verifyQuickRunCwdAccess,
  verifyQuickRunEnvFile,
  verifyQuickRunExecutable,
  verifyQuickRunScriptFile,
} from './preflight.ts';
import { waitForQuickRunReadiness } from './readiness.ts';
import { quickRunEnvironmentPlace } from './render.ts';
import { resetFailedAndRestartSystemdUnit, startQuickRunSystemd } from './systemd.ts';

/** Inputs to start, update, or preview a declaration-free ad-hoc managed process. */
export interface StartQuickRunInput {
  command: readonly string[];
  cwd: string;
  name?: string;
  project?: string;
  environment?: string;
  boot?: DevStandBootPolicy;
  readinessUrl?: string;
  readinessTimeoutMs?: number;
  dryRun?: boolean;
  noRestart?: boolean;
  env?: Readonly<Record<string, string>>;
  envFile?: string;
  port?: number;
  memoryMb?: number;
  cpuPercent?: number;
  user?: string;
  group?: string;
  allowRoot?: boolean;
  bunPath?: string;
  restart?: QuickRunRestartPolicy;
  stopTimeoutMs?: number;
  processType?: QuickRunProcessType;
  driver?: DevStandHostDriver;
}

/** Result of `startQuickRun` and `updateQuickRun`. */
export interface StartQuickRunResult {
  action: 'created' | 'updated' | 'unchanged' | 'dry-run';
  dryRun?: true;
  restarted?: boolean;
  unitPath: string;
  contentSha256: string;
  contents?: string;
  user: string;
  group: string;
  process: QuickRunStatusEntry;
}

/** Result of `stopQuickRun`. */
export interface StopQuickRunResult {
  name: string;
  unit: string;
  wasActive: boolean;
  persistedOffAtBoot?: boolean;
  process: QuickRunStatusEntry;
}

/** Result of `restartQuickRun`. */
export interface RestartQuickRunResult {
  name: string;
  unit: string;
  process: QuickRunStatusEntry;
}

/** Result of `deleteQuickRun`. */
export interface DeleteQuickRunResult {
  name: string;
  unit: string;
  unitPath: string;
  wasActive: boolean;
}

/**
 * Create (or atomically update, or preview with `dryRun`) an isolated, resource-bounded
 * systemd `.service` unit or macOS LaunchAgent for a command without any declaration file.
 */
export async function startQuickRun(
  input: StartQuickRunInput,
): Promise<StartQuickRunResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunSupportedHost(driver, 'run');
  const processType =
    input.processType !== undefined
      ? assertQuickRunProcessType(input.processType)
      : undefined;
  const project =
    input.project !== undefined ? assertQuickRunProject(input.project) : undefined;
  const environment =
    input.environment !== undefined
      ? assertQuickRunEnvironment(input.environment)
      : undefined;
  const boot = input.boot !== undefined ? assertQuickRunBootPolicy(input.boot) : 'auto';
  const readinessUrl =
    input.readinessUrl !== undefined
      ? assertQuickRunReadinessUrl(input.readinessUrl)
      : undefined;
  if (processType !== undefined && driver.platform !== 'darwin') {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      '--process-type is only supported on macOS (launchd)',
    );
  }
  const dryRun = input.dryRun === true;
  const noRestart = input.noRestart === true;
  if (!dryRun) {
    assertQuickRunRootForSystemUnitDir(driver, 'run');
  }

  const normalized = normalizeQuickRunCommand(input.command);
  const canonicalCwd = await resolveQuickRunCwd(input.cwd);
  const name =
    input.name !== undefined
      ? assertQuickRunName(input.name)
      : deriveQuickRunName({ cwd: canonicalCwd, command: normalized });

  const defaults = await resolveQuickRunDefaults({
    canonicalCwd,
    driver,
    ...(input.user !== undefined ? { user: input.user } : {}),
    ...(input.group !== undefined ? { group: input.group } : {}),
    ...(input.allowRoot ? { allowRoot: true } : {}),
    ...(input.bunPath !== undefined ? { bunPath: input.bunPath } : {}),
    ...(input.memoryMb !== undefined ? { memoryMb: input.memoryMb } : {}),
    ...(input.cpuPercent !== undefined ? { cpuPercent: input.cpuPercent } : {}),
  });

  await verifyQuickRunCwdAccess(canonicalCwd, defaults.identity);
  const resolvedExecutable = await verifyQuickRunExecutable({
    declared: normalized.executable,
    canonicalCwd,
    ...(defaults.bunPath !== undefined ? { bunPath: defaults.bunPath } : {}),
    ...(defaults.preferredBinDirs !== undefined
      ? { preferredBinDirs: defaults.preferredBinDirs }
      : {}),
    driver,
    identity: defaults.identity,
  });
  if (normalized.scriptTarget !== null) {
    await verifyQuickRunScriptFile({
      canonicalCwd,
      scriptTarget: normalized.scriptTarget,
      identity: defaults.identity,
    });
  }
  const canonicalEnvFile =
    input.envFile !== undefined
      ? await verifyQuickRunEnvFile({
          canonicalCwd,
          rawEnvFile: input.envFile,
          identity: defaults.identity,
        })
      : null;

  const stopTimeoutMs =
    input.stopTimeoutMs !== undefined
      ? assertQuickRunStopTimeoutMs(input.stopTimeoutMs)
      : DEFAULT_QUICK_RUN_STOP_TIMEOUT_MS;

  const common = {
    driver,
    name,
    ...(project !== undefined ? { project } : {}),
    ...(environment !== undefined ? { environment } : {}),
    boot,
    ...(readinessUrl !== undefined ? { readinessUrl } : {}),
    ...(input.readinessTimeoutMs !== undefined
      ? { readinessTimeoutMs: input.readinessTimeoutMs }
      : {}),
    dryRun,
    noRestart,
    cwd: canonicalCwd,
    declaredExecutable: normalized.executable,
    resolvedExecutable,
    args: normalized.args,
    identity: defaults.identity,
    env: input.env ?? {},
    envFile: canonicalEnvFile,
    port: input.port ?? null,
    memoryMb: defaults.memoryMb,
    cpuPercent: defaults.cpuPercent,
    restart: input.restart ?? 'on-failure',
    stopTimeoutMs,
  };

  if (driver.platform === 'darwin') {
    return await startQuickRunLaunchd({
      ...common,
      ...(processType !== undefined ? { processType } : {}),
    });
  }
  return await startQuickRunSystemd(common);
}

/** Restart an owned quick-run service, clearing any failed systemd start-limit first. */
export async function restartQuickRun(input: {
  name: string;
  driver?: DevStandHostDriver;
}): Promise<RestartQuickRunResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunSupportedHost(driver, 'restart');
  assertQuickRunRootForSystemUnitDir(driver, 'restart');
  const owned = await loadOwnedQuickRunUnit({ name: input.name, driver });
  if (driver.platform === 'darwin') {
    return await restartQuickRunLaunchd(driver, owned);
  }
  const live = (await driver.showUnits([owned.unit])).get(owned.unit);
  if (isSystemdUnitActive(live)) {
    await resetFailedAndRestartSystemdUnit(
      driver,
      owned.unit,
      owned.ownership.stopTimeoutMs,
    );
  } else {
    const systemctl = async (args: readonly string[]) => {
      const outcome = await driver.runSystemctl(args);
      requireQuickRunSystemctlZero(outcome, `systemctl ${args.join(' ')}`);
      return commandText(outcome, 'stdout', { trim: false, invalid: 'replace' });
    };
    try {
      if (owned.ownership.boot !== 'manual') {
        await systemctl(['enable', owned.unit]);
      }
      await startSystemdUnit(owned.unit, {
        query: systemctl,
        run: async (args) => {
          await systemctl(args);
        },
      });
    } catch (error) {
      if (error instanceof QuickRunRefusal) throw error;
      throw new QuickRunRefusal(
        'quick-run-command-failed',
        error instanceof Error ? error.message : String(error),
        { cause: error },
      );
    }
  }
  if (owned.ownership.readinessUrl !== undefined) {
    await waitForQuickRunReadiness({
      name: owned.ownership.name,
      unit: owned.unit,
      readinessUrl: owned.ownership.readinessUrl,
      driver,
      inspectState: async () => (await driver.showUnits([owned.unit])).get(owned.unit),
    });
  }
  const [snapshots, enabledState] = await Promise.all([
    driver.showUnits([owned.unit]),
    queryUnitEnabledState(driver, owned.unit),
  ]);
  return {
    name: owned.ownership.name,
    unit: owned.unit,
    process: buildQuickRunStatusEntry({
      unit: owned.unit,
      ownership: owned.ownership,
      snapshot: snapshots.get(owned.unit),
      enabledState,
    }),
  };
}

/** Stop an owned quick-run service while keeping its unit/plist file on disk. */
export async function stopQuickRun(input: {
  name: string;
  persist?: boolean;
  driver?: DevStandHostDriver;
}): Promise<StopQuickRunResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunSupportedHost(driver, 'stop');
  assertQuickRunRootForSystemUnitDir(driver, 'stop');
  const owned = await loadOwnedQuickRunUnit({ name: input.name, driver });
  if (driver.platform === 'darwin') {
    return await stopQuickRunLaunchd(driver, owned, {
      ...(input.persist ? { persist: true } : {}),
    });
  }
  const live = (await driver.showUnits([owned.unit])).get(owned.unit);
  const wasActive = isSystemdUnitActive(live);
  if (wasActive) {
    const stopCommandTimeoutMs = Math.max(30_000, owned.ownership.stopTimeoutMs + 15_000);
    requireQuickRunSystemctlZero(
      await driver.runSystemctl(['stop', '--', owned.unit], {
        timeoutMs: stopCommandTimeoutMs,
      }),
      `systemctl stop ${owned.unit}`,
    );
  }
  if (input.persist) {
    requireQuickRunSystemctlZero(
      await driver.runSystemctl(['disable', '--', owned.unit]),
      `systemctl disable ${owned.unit}`,
    );
  }
  const [snapshots, enabledState] = await Promise.all([
    driver.showUnits([owned.unit]),
    queryUnitEnabledState(driver, owned.unit),
  ]);
  return {
    name: owned.ownership.name,
    unit: owned.unit,
    wasActive,
    ...(input.persist ? { persistedOffAtBoot: true } : {}),
    process: buildQuickRunStatusEntry({
      unit: owned.unit,
      ownership: owned.ownership,
      snapshot: snapshots.get(owned.unit),
      enabledState,
    }),
  };
}

/** Stop, disable/bootout, and unlink an owned quick-run service definition. */
export async function deleteQuickRun(input: {
  name: string;
  driver?: DevStandHostDriver;
}): Promise<DeleteQuickRunResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunSupportedHost(driver, 'delete');
  assertQuickRunRootForSystemUnitDir(driver, 'delete');
  const owned = await loadOwnedQuickRunUnit({ name: input.name, driver });
  if (driver.platform === 'darwin') {
    return await deleteQuickRunLaunchd(driver, owned);
  }
  const live = (await driver.showUnits([owned.unit])).get(owned.unit);
  const wasActive = isSystemdUnitActive(live);
  if (wasActive) {
    const stopCommandTimeoutMs = Math.max(30_000, owned.ownership.stopTimeoutMs + 15_000);
    requireQuickRunSystemctlZero(
      await driver.runSystemctl(['stop', '--', owned.unit], {
        timeoutMs: stopCommandTimeoutMs,
      }),
      `systemctl stop ${owned.unit}`,
    );
  }
  requireQuickRunSystemctlZero(
    await driver.runSystemctl(['disable', '--', owned.unit]),
    `systemctl disable ${owned.unit}`,
  );
  await orNullWhenAbsent(() => unlink(owned.path));
  await rm(quickRunEnvironmentPlace(driver.stateRoot, owned.unit), {
    recursive: true,
    force: true,
  });
  requireQuickRunSystemctlZero(
    await driver.runSystemctl(['daemon-reload']),
    'systemctl daemon-reload',
  );
  // tolerates: reset-failed exits non-zero when the deleted unit was not in failed state.
  await driver.runSystemctl(['reset-failed', '--', owned.unit]).catch(() => undefined);
  return {
    name: owned.ownership.name,
    unit: owned.unit,
    unitPath: owned.path,
    wasActive,
  };
}
