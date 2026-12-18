import { mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { commandText } from '../../../src/command.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { startSystemdUnit } from '../adapters/systemd-unit-start.ts';
import { DevStandRunnerRefusal } from '../dev-stand/contract.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
  isSystemdUnitActive,
} from '../dev-stand/host-driver.ts';
import {
  readBoundedRegularFileNoFollow,
  verifyNoHostUnitShadowing,
} from '../dev-stand/ownership.ts';
import {
  refuseHostUnitHidingItsPaths,
  UnitPathHiddenByIsolationRefusal,
} from '../supervisor/unit-hidden-paths.ts';
import {
  assertQuickRunName,
  assertQuickRunProcessType,
  assertQuickRunStopTimeoutMs,
  DEFAULT_QUICK_RUN_STOP_TIMEOUT_MS,
  deriveQuickRunName,
  normalizeQuickRunCommand,
  type QuickRunProcessType,
  QuickRunRefusal,
  type QuickRunRestartPolicy,
  quickRunUnitName,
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
import { verifyQuickRunOwnership } from './ownership.ts';
import {
  assertQuickRunRootForSystemUnitDir,
  assertQuickRunSupportedHost,
  resolveQuickRunCwd,
  verifyQuickRunCwdAccess,
  verifyQuickRunEnvFile,
  verifyQuickRunExecutable,
  verifyQuickRunScriptFile,
} from './preflight.ts';
import { renderQuickRunUnit } from './render.ts';

/** Inputs to start or update a declaration-free quick-run systemd process. */
interface StartQuickRunInput {
  command: readonly string[];
  cwd: string;
  name?: string;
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

/** Result of `startQuickRun`. */
export interface StartQuickRunResult {
  action: 'created' | 'updated' | 'unchanged';
  unitPath: string;
  contentSha256: string;
  user: string;
  group: string;
  process: QuickRunStatusEntry;
}

/** Result of `stopQuickRun`. */
export interface StopQuickRunResult {
  name: string;
  unit: string;
  wasActive: boolean;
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

async function resetFailedAndRestartUnit(
  driver: DevStandHostDriver,
  unit: string,
  stopTimeoutMs?: number,
): Promise<void> {
  // tolerates: reset-failed exits non-zero when the unit is not currently in failed state.
  await driver.runSystemctl(['reset-failed', '--', unit]).catch(() => undefined);
  const timeoutMs =
    stopTimeoutMs !== undefined ? Math.max(30_000, stopTimeoutMs + 15_000) : undefined;
  requireQuickRunSystemctlZero(
    await driver.runSystemctl(
      ['restart', '--', unit],
      timeoutMs !== undefined ? { timeoutMs } : undefined,
    ),
    `systemctl restart ${unit}`,
  );
}

/**
 * Create (or atomically update) an isolated, resource-bounded systemd `.service` unit for a
 * command without any declaration file, enable it at boot, and start it via `systemctl enable --now`.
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
  if (processType !== undefined && driver.platform !== 'darwin') {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      '--process-type is only supported on macOS (launchd)',
    );
  }
  assertQuickRunRootForSystemUnitDir(driver, 'run');

  const normalized = normalizeQuickRunCommand(input.command);
  const canonicalCwd = await resolveQuickRunCwd(input.cwd);
  const name =
    input.name !== undefined
      ? assertQuickRunName(input.name)
      : deriveQuickRunName({ cwd: canonicalCwd, command: normalized });
  const unit = quickRunUnitName(name);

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

  if (driver.platform === 'darwin') {
    return await startQuickRunLaunchd({
      driver,
      name,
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
      ...(processType !== undefined ? { processType } : {}),
    });
  }

  const rendered = renderQuickRunUnit({
    name,
    cwd: canonicalCwd,
    declaredExecutable: normalized.executable,
    resolvedExecutable,
    args: normalized.args,
    user: defaults.identity.user,
    group: defaults.identity.group,
    env: input.env ?? {},
    envFile: canonicalEnvFile,
    port: input.port ?? null,
    memoryMb: defaults.memoryMb,
    cpuPercent: defaults.cpuPercent,
    restart: input.restart ?? 'on-failure',
    stopTimeoutMs,
  });

  const unitPath = path.join(driver.systemdUnitDir, unit);
  const existingRead = await readBoundedRegularFileNoFollow(unitPath);
  if (existingRead.status === 'refused') {
    throw new QuickRunRefusal('quick-run-ownership-refused', existingRead.detail);
  }
  if (existingRead.status === 'present') {
    verifyQuickRunOwnership({
      unitPath,
      expectedName: name,
      bytes: existingRead.bytes,
    });
  } else {
    const existingSnapshots = await driver.showUnits([unit]);
    try {
      await verifyNoHostUnitShadowing({
        unit,
        systemdUnitDir: driver.systemdUnitDir,
        vendorUnitDirs: driver.vendorUnitDirs,
        showUnit: async (targetUnit) => existingSnapshots.get(targetUnit) ?? null,
      });
    } catch (error) {
      if (error instanceof DevStandRunnerRefusal) {
        throw new QuickRunRefusal('quick-run-unit-shadows-host-unit', error.message, {
          cause: error,
        });
      }
      throw error;
    }
  }

  try {
    refuseHostUnitHidingItsPaths(unitPath, rendered.contents);
  } catch (error) {
    if (error instanceof UnitPathHiddenByIsolationRefusal) {
      throw new QuickRunRefusal('quick-run-cwd-invalid', error.message, { cause: error });
    }
    throw error;
  }

  await mkdir(driver.systemdUnitDir, { recursive: true });
  const existingSha =
    existingRead.status === 'present' ? sha256Hex(existingRead.bytes) : null;
  let action: StartQuickRunResult['action'];
  if (existingSha === null) {
    await writeFileAtomic(unitPath, rendered.contents, {
      mode: 0o644,
      durability: 'directory',
    });
    action = 'created';
  } else if (existingSha !== rendered.contentSha256) {
    await writeFileAtomic(unitPath, rendered.contents, {
      mode: 0o644,
      durability: 'directory',
    });
    action = 'updated';
  } else {
    action = 'unchanged';
  }

  requireQuickRunSystemctlZero(
    await driver.runSystemctl(['daemon-reload']),
    'systemctl daemon-reload',
  );

  const beforeStart = (await driver.showUnits([unit])).get(unit);
  const wasActive = isSystemdUnitActive(beforeStart);
  if (action === 'updated' && wasActive) {
    requireQuickRunSystemctlZero(
      await driver.runSystemctl(['enable', '--', unit]),
      `systemctl enable ${unit}`,
    );
    await resetFailedAndRestartUnit(driver, unit, stopTimeoutMs);
  } else if (!wasActive) {
    if (beforeStart?.activeState === 'failed') {
      // tolerates: reset-failed clears a spent start limit before enabling and starting.
      await driver.runSystemctl(['reset-failed', '--', unit]).catch(() => undefined);
    }
    requireQuickRunSystemctlZero(
      await driver.runSystemctl(['enable', '--now', '--', unit]),
      `systemctl enable --now ${unit}`,
    );
  } else {
    requireQuickRunSystemctlZero(
      await driver.runSystemctl(['enable', '--', unit]),
      `systemctl enable ${unit}`,
    );
  }

  const [liveSnapshots, enabledState] = await Promise.all([
    driver.showUnits([unit]),
    queryUnitEnabledState(driver, unit),
  ]);
  const owned = await loadOwnedQuickRunUnit({
    name,
    driver,
  });
  return {
    action,
    unitPath,
    contentSha256: rendered.contentSha256,
    user: defaults.identity.user,
    group: defaults.identity.group,
    process: buildQuickRunStatusEntry({
      unit,
      ownership: owned.ownership,
      snapshot: liveSnapshots.get(unit),
      enabledState,
    }),
  };
}

/** Restart an owned quick-run service, clearing any failed systemd start-limit first. */
export async function restartQuickRun(input: {
  name: string;
  driver?: DevStandHostDriver;
}): Promise<RestartQuickRunResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunSupportedHost(driver, 'restart');
  assertQuickRunRootForSystemUnitDir(driver, 'restart');
  const owned = await loadOwnedQuickRunUnit({
    name: input.name,
    driver,
  });
  if (driver.platform === 'darwin') {
    return await restartQuickRunLaunchd(driver, owned);
  }
  const live = (await driver.showUnits([owned.unit])).get(owned.unit);
  if (isSystemdUnitActive(live)) {
    await resetFailedAndRestartUnit(driver, owned.unit, owned.ownership.stopTimeoutMs);
  } else {
    const systemctl = async (args: readonly string[]) => {
      const outcome = await driver.runSystemctl(args);
      requireQuickRunSystemctlZero(outcome, `systemctl ${args.join(' ')}`);
      return commandText(outcome, 'stdout', { trim: false, invalid: 'replace' });
    };
    try {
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
  driver?: DevStandHostDriver;
}): Promise<StopQuickRunResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunSupportedHost(driver, 'stop');
  assertQuickRunRootForSystemUnitDir(driver, 'stop');
  const owned = await loadOwnedQuickRunUnit({
    name: input.name,
    driver,
  });
  if (driver.platform === 'darwin') {
    return await stopQuickRunLaunchd(driver, owned);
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
  const [snapshots, enabledState] = await Promise.all([
    driver.showUnits([owned.unit]),
    queryUnitEnabledState(driver, owned.unit),
  ]);
  return {
    name: owned.ownership.name,
    unit: owned.unit,
    wasActive,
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
  const owned = await loadOwnedQuickRunUnit({
    name: input.name,
    driver,
  });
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
