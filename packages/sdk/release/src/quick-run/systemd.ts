import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { DevStandRunnerRefusal } from '../dev-stand/contract.ts';
import {
  type DevStandHostDriver,
  type DevStandResolvedIdentity,
  isSystemdUnitActive,
} from '../dev-stand/host-driver.ts';
import {
  readBoundedRegularFileNoFollow,
  verifyNoHostUnitShadowing,
} from '../dev-stand/ownership.ts';
import type { DevStandBootPolicy } from '../dev-stand/platform-schemas.ts';
import {
  removeEarlierServiceEnvironmentFiles,
  writeServiceEnvironmentFile,
} from '../supervisor/service-environment-files.ts';
import {
  refuseHostUnitHidingItsPaths,
  UnitPathHiddenByIsolationRefusal,
} from '../supervisor/unit-hidden-paths.ts';
import {
  DEFAULT_QUICK_RUN_ENVIRONMENT,
  QuickRunRefusal,
  type QuickRunRestartPolicy,
  quickRunUnitName,
} from './contract.ts';
import type { StartQuickRunResult } from './lifecycle.ts';
import {
  buildQuickRunStatusEntry,
  loadOwnedQuickRunUnit,
  queryUnitEnabledState,
  requireQuickRunSystemctlZero,
} from './observe.ts';
import { parseQuickRunOwnership, verifyQuickRunOwnership } from './ownership.ts';
import { waitForQuickRunReadiness } from './readiness.ts';
import { quickRunEnvironmentPlace, renderQuickRunUnit } from './render.ts';

/** Clear a failed start-limit counter and restart an owned systemd service. */
export async function resetFailedAndRestartSystemdUnit(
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

/** Create, update, or dry-run preview an owned Linux systemd quick-run service. */
export async function startQuickRunSystemd(input: {
  driver: DevStandHostDriver;
  name: string;
  project?: string;
  environment?: string;
  boot: DevStandBootPolicy;
  readinessUrl?: string;
  readinessTimeoutMs?: number;
  dryRun: boolean;
  noRestart: boolean;
  cwd: string;
  declaredExecutable: string;
  resolvedExecutable: string;
  args: readonly string[];
  identity: DevStandResolvedIdentity;
  env: Readonly<Record<string, string>>;
  envFile: string | null;
  port: number | null;
  memoryMb: number;
  cpuPercent: number;
  restart: QuickRunRestartPolicy;
  stopTimeoutMs: number;
}): Promise<StartQuickRunResult> {
  const { driver, name } = input;
  const unit = quickRunUnitName(name);
  const environmentPlace = quickRunEnvironmentPlace(driver.stateRoot, unit);
  const rendered = renderQuickRunUnit({
    name,
    ...(input.project !== undefined ? { project: input.project } : {}),
    ...(input.environment !== undefined ? { environment: input.environment } : {}),
    boot: input.boot,
    ...(input.readinessUrl !== undefined ? { readinessUrl: input.readinessUrl } : {}),
    cwd: input.cwd,
    declaredExecutable: input.declaredExecutable,
    resolvedExecutable: input.resolvedExecutable,
    args: input.args,
    user: input.identity.user,
    group: input.identity.group,
    env: input.env,
    envFile: input.envFile,
    environmentPlace,
    port: input.port,
    memoryMb: input.memoryMb,
    cpuPercent: input.cpuPercent,
    restart: input.restart,
    stopTimeoutMs: input.stopTimeoutMs,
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
  } else if (!input.dryRun) {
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

  if (input.dryRun) {
    const previewOwnership = parseQuickRunOwnership(rendered.contents);
    if (previewOwnership === null) {
      throw new QuickRunRefusal(
        'quick-run-command-failed',
        `rendered unit for "${name}" failed internal ownership parse`,
      );
    }
    return {
      action: 'dry-run',
      dryRun: true,
      unitPath,
      contentSha256: rendered.contentSha256,
      contents: rendered.contents,
      user: input.identity.user,
      group: input.identity.group,
      process: buildQuickRunStatusEntry({
        unit,
        ownership: {
          ...previewOwnership,
          environment:
            previewOwnership.environment ??
            input.environment ??
            DEFAULT_QUICK_RUN_ENVIRONMENT,
        },
        snapshot: {
          unit,
          loadState: 'dry-run',
          activeState: 'inactive',
          subState: 'dead',
          fragmentPath: unitPath,
          mainPid: null,
          memoryCurrentBytes: null,
        },
        enabledState: input.boot === 'manual' ? 'disabled' : 'enabled',
      }),
    };
  }

  await mkdir(driver.systemdUnitDir, { recursive: true });
  await writeServiceEnvironmentFile(rendered.environmentFile);
  const existingSha =
    existingRead.status === 'present' ? sha256Hex(existingRead.bytes) : null;
  let action: 'created' | 'updated' | 'unchanged';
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
  await removeEarlierServiceEnvironmentFiles(environmentPlace, rendered.environmentFile);

  const isManualBoot = input.boot === 'manual';
  if (input.noRestart) {
    if (isManualBoot) {
      requireQuickRunSystemctlZero(
        await driver.runSystemctl(['disable', '--', unit]),
        `systemctl disable ${unit}`,
      );
    } else {
      requireQuickRunSystemctlZero(
        await driver.runSystemctl(['enable', '--', unit]),
        `systemctl enable ${unit}`,
      );
    }
  } else {
    const beforeStart = (await driver.showUnits([unit])).get(unit);
    const wasActive = isSystemdUnitActive(beforeStart);
    if (isManualBoot) {
      if (existingSha !== null) {
        requireQuickRunSystemctlZero(
          await driver.runSystemctl(['disable', '--', unit]),
          `systemctl disable ${unit}`,
        );
      }
      if (action === 'updated' && wasActive) {
        await resetFailedAndRestartSystemdUnit(driver, unit, input.stopTimeoutMs);
      } else if (!wasActive) {
        if (beforeStart?.activeState === 'failed') {
          // tolerates: reset-failed clears a spent start limit before starting.
          await driver.runSystemctl(['reset-failed', '--', unit]).catch(() => undefined);
        }
        requireQuickRunSystemctlZero(
          await driver.runSystemctl(['start', '--', unit]),
          `systemctl start ${unit}`,
        );
      }
    } else if (action === 'updated' && wasActive) {
      requireQuickRunSystemctlZero(
        await driver.runSystemctl(['enable', '--', unit]),
        `systemctl enable ${unit}`,
      );
      await resetFailedAndRestartSystemdUnit(driver, unit, input.stopTimeoutMs);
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

    if (input.readinessUrl !== undefined) {
      await waitForQuickRunReadiness({
        name,
        unit,
        readinessUrl: input.readinessUrl,
        ...(input.readinessTimeoutMs !== undefined
          ? { timeoutMs: input.readinessTimeoutMs }
          : {}),
        driver,
        inspectState: async () => (await driver.showUnits([unit])).get(unit),
      });
    }
  }

  const [liveSnapshots, enabledState] = await Promise.all([
    driver.showUnits([unit]),
    queryUnitEnabledState(driver, unit),
  ]);
  const owned = await loadOwnedQuickRunUnit({ name, driver });
  return {
    action,
    ...(input.noRestart ? { restarted: false } : {}),
    unitPath,
    contentSha256: rendered.contentSha256,
    user: input.identity.user,
    group: input.identity.group,
    process: buildQuickRunStatusEntry({
      unit,
      ownership: owned.ownership,
      snapshot: liveSnapshots.get(unit),
      enabledState,
    }),
  };
}
