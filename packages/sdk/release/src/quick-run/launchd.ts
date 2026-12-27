import { mkdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { isLaunchdStartingState } from 'stitchkit/service-host';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import {
  type DevStandHostDriver,
  type DevStandResolvedIdentity,
  isSystemdUnitActive,
} from '../dev-stand/host-driver.ts';
import { readBoundedRegularFileNoFollow } from '../dev-stand/ownership.ts';
import type { DevStandBootPolicy } from '../dev-stand/platform-schemas.ts';
import { removeJobNames } from '../process/run-process-names.ts';
import {
  existingLaunchdOwner,
  launchdCommandOwner,
} from '../supervisor/launchd-application.ts';
import {
  recordPendingLaunchdDefinition,
  runsEarlierLaunchdDefinition,
} from '../supervisor/launchd-loaded-definition.ts';
import {
  removeLaunchdProcessLogs,
  rotateLaunchdLogFile,
} from '../supervisor/launchd-log-rotation.ts';
import {
  LaunchdAgentRefusal,
  loadAndStartLaunchdAgent,
  requireLaunchctlZero,
  restartLaunchdAgent,
  sameLaunchdPlistPath,
  stopLaunchdAgent,
} from '../supervisor/launchd-managed-agent.ts';
import {
  type LaunchdAgentInspection,
  launchdSnapshotToUnitSnapshot,
  waitForLaunchdStartSettlement,
} from '../supervisor/launchd-managed-inspect.ts';
import { parseLaunchdQuickRunOwnership } from '../supervisor/launchd-managed-ownership.ts';
import {
  type ManagedLaunchdLauncher,
  quickRunLaunchdPlistFilename,
} from '../supervisor/launchd-managed-plist.ts';
import { requireConsistentLaunchdJob } from '../supervisor/launchd-signed-launcher.ts';
import {
  DEFAULT_QUICK_RUN_ENVIRONMENT,
  type QuickRunProcessType,
  QuickRunRefusal,
  type QuickRunRestartPolicy,
} from './contract.ts';
import { renderQuickRunLaunchdPlist } from './launchd-render.ts';
import { signQuickRunLaunchd } from './launchd-signing.ts';
import type {
  DeleteQuickRunResult,
  RestartQuickRunResult,
  StartQuickRunResult,
  StopQuickRunResult,
} from './lifecycle.ts';
import {
  buildQuickRunStatusEntry,
  inspectQuickRunLaunchdEntry,
  inspectQuickRunLaunchdRaw,
  loadOwnedQuickRunUnit,
  mapLaunchdRefusal,
  quickRunLaunchdLogPath,
  resolveQuickRunLaunchdDomain,
} from './observe.ts';
import {
  type OwnedQuickRunUnitFile,
  verifyQuickRunLaunchdOwnership,
} from './ownership.ts';
import { waitForQuickRunReadiness } from './readiness.ts';

async function settleLaunchdJob(
  driver: DevStandHostDriver,
  input: {
    domain: string;
    label: string;
    mode: 'bootstrap' | 'kickstart';
    previousPid?: number | null;
    previousRuns?: number | null;
    timeoutMs?: number;
  },
): Promise<LaunchdAgentInspection> {
  return await waitForLaunchdStartSettlement({
    ...input,
    runLaunchctl: driver.runLaunchctl,
    readProcessMetrics: driver.readLaunchdProcessMetrics,
    ...(driver.now !== undefined ? { now: driver.now } : {}),
    ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
  });
}

async function applyLaunchdBootFlag(
  driver: DevStandHostDriver,
  domain: string,
  label: string,
  isManualBoot: boolean,
): Promise<void> {
  try {
    const bootCmd = isManualBoot ? 'disable' : 'enable';
    requireLaunchctlZero(
      await driver.runLaunchctl([bootCmd, `${domain}/${label}`]),
      `launchctl ${bootCmd} ${domain}/${label}`,
    );
  } catch (error) {
    mapLaunchdRefusal(error);
  }
}

/** Create or update an owned macOS LaunchAgent for a quick-run process and start it. */
export async function startQuickRunLaunchd(input: {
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
  processType?: QuickRunProcessType;
}): Promise<StartQuickRunResult> {
  const { driver, name } = input;
  const plistPath = path.join(
    driver.launchdAgentsDir,
    quickRunLaunchdPlistFilename(name),
  );
  const existingRead = await readBoundedRegularFileNoFollow(plistPath);
  if (existingRead.status === 'refused') {
    throw new QuickRunRefusal('quick-run-ownership-refused', existingRead.detail);
  }
  let existingStopTimeoutMs: number | undefined;
  if (existingRead.status === 'present') {
    const existingOwnership = verifyQuickRunLaunchdOwnership({
      plistPath,
      expectedName: name,
      bytes: existingRead.bytes,
    });
    existingStopTimeoutMs = existingOwnership.stopTimeoutMs;
  }

  const fallback = await driver.signedLaunchdLauncher();
  let launcher: ManagedLaunchdLauncher;
  try {
    if (existingRead.status === 'present') {
      const xml = new TextDecoder().decode(existingRead.bytes);
      requireConsistentLaunchdJob(xml, await existingLaunchdOwner(xml, fallback));
    }
    launcher = await launchdCommandOwner(input.resolvedExecutable, fallback);
  } catch (error) {
    mapLaunchdRefusal(error);
  }
  const rendered = await renderQuickRunLaunchdPlist({
    name,
    ...(input.project !== undefined ? { project: input.project } : {}),
    ...(input.environment !== undefined ? { environment: input.environment } : {}),
    boot: input.boot,
    ...(input.readinessUrl !== undefined ? { readinessUrl: input.readinessUrl } : {}),
    cwd: input.cwd,
    declaredExecutable: input.declaredExecutable,
    resolvedExecutable: input.resolvedExecutable,
    args: input.args,
    env: input.env,
    envFile: input.envFile,
    port: input.port,
    memoryMb: input.memoryMb,
    cpuPercent: input.cpuPercent,
    restart: input.restart,
    stopTimeoutMs: input.stopTimeoutMs,
    ...(input.processType !== undefined ? { processType: input.processType } : {}),
    homeDir: driver.homeDir,
    launchdLogRoot: driver.launchdLogRoot,
    launcher,
  });

  if (input.dryRun) {
    const previewOwnership = parseLaunchdQuickRunOwnership(rendered.contents);
    if (previewOwnership === null) {
      throw new QuickRunRefusal(
        'quick-run-command-failed',
        `rendered LaunchAgent plist for "${name}" failed internal ownership parse`,
      );
    }
    return {
      action: 'dry-run',
      dryRun: true,
      unitPath: plistPath,
      contentSha256: rendered.contentSha256,
      contents: rendered.contents,
      user: input.identity.user,
      group: input.identity.group,
      process: buildQuickRunStatusEntry({
        unit: rendered.label,
        ownership: {
          ...previewOwnership,
          environment:
            previewOwnership.environment ??
            input.environment ??
            DEFAULT_QUICK_RUN_ENVIRONMENT,
        },
        snapshot: {
          unit: rendered.label,
          loadState: 'dry-run',
          activeState: 'inactive',
          subState: 'dead',
          fragmentPath: plistPath,
          mainPid: null,
          memoryCurrentBytes: null,
        },
        enabledState: input.boot === 'manual' ? 'disabled' : 'enabled',
        logPath: rendered.logPath,
      }),
    };
  }

  const domain = await resolveQuickRunLaunchdDomain(driver);
  const before = await inspectQuickRunLaunchdRaw({
    driver,
    domain,
    label: rendered.label,
  });
  if (before.loaded && !sameLaunchdPlistPath(before.plistPath, plistPath)) {
    throw new QuickRunRefusal(
      'quick-run-unit-shadows-host-unit',
      `launchd job ${domain}/${rendered.label} is bound to foreign plist "${before.plistPath ?? '<unknown>'}" (expected "${plistPath}")`,
    );
  }

  await mkdir(driver.launchdAgentsDir, { recursive: true });
  await mkdir(path.dirname(rendered.logPath), { recursive: true });
  if (!input.noRestart) {
    await rotateLaunchdLogFile(rendered.logPath);
  }

  const existingSha =
    existingRead.status === 'present' ? sha256Hex(existingRead.bytes) : null;
  let action: 'created' | 'updated' | 'unchanged';
  if (existingSha === null) {
    await writeFileAtomic(plistPath, rendered.contents, {
      mode: 0o600,
      durability: 'directory',
    });
    action = 'created';
  } else if (existingSha !== rendered.contentSha256) {
    await writeFileAtomic(plistPath, rendered.contents, {
      mode: 0o600,
      durability: 'directory',
    });
    await recordPendingLaunchdDefinition(driver.stateRoot, rendered.label);
    action = 'updated';
  } else {
    action = 'unchanged';
  }

  const isManualBoot = input.boot === 'manual';
  let settledInspection: LaunchdAgentInspection | undefined;
  if (input.noRestart) {
    await applyLaunchdBootFlag(driver, domain, rendered.label, isManualBoot);
  } else if (
    action !== 'unchanged' ||
    !before.loaded ||
    (await runsEarlierLaunchdDefinition({
      stateRoot: driver.stateRoot,
      label: rendered.label,
      plistPath,
      loaded: before,
    })) ||
    (before.state !== 'running' && !isLaunchdStartingState(before.state))
  ) {
    try {
      await loadAndStartLaunchdAgent({
        stateRoot: driver.stateRoot,
        domain,
        label: rendered.label,
        plistPath,
        stopTimeoutMs: Math.max(
          existingStopTimeoutMs ?? input.stopTimeoutMs,
          input.stopTimeoutMs,
        ),
        runLaunchctl: driver.runLaunchctl,
        ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
        startNow: isManualBoot,
        disableAtBoot: isManualBoot,
      });
      settledInspection = await settleLaunchdJob(driver, {
        domain,
        label: rendered.label,
        mode: 'bootstrap',
      });
    } catch (error) {
      if (
        action === 'created' &&
        error instanceof LaunchdAgentRefusal &&
        error.code === 'launchd-foreign-label'
      ) {
        await orNullWhenAbsent(() => unlink(plistPath));
      }
      mapLaunchdRefusal(error);
    }
  } else if (isLaunchdStartingState(before.state)) {
    try {
      settledInspection = await settleLaunchdJob(driver, {
        domain,
        label: rendered.label,
        mode: 'bootstrap',
      });
    } catch (error) {
      mapLaunchdRefusal(error);
    }
  } else {
    await applyLaunchdBootFlag(driver, domain, rendered.label, isManualBoot);
  }

  if (!input.noRestart && input.readinessUrl !== undefined) {
    await waitForQuickRunReadiness({
      name,
      unit: rendered.label,
      readinessUrl: input.readinessUrl,
      ...(input.readinessTimeoutMs !== undefined
        ? { timeoutMs: input.readinessTimeoutMs }
        : {}),
      driver,
      inspectState: async () =>
        launchdSnapshotToUnitSnapshot(
          rendered.label,
          plistPath,
          true,
          await inspectQuickRunLaunchdRaw({ driver, domain, label: rendered.label }),
          'service',
        ),
    });
    settledInspection = await inspectQuickRunLaunchdRaw({
      driver,
      domain,
      label: rendered.label,
    });
  }

  await driver.retirePreviousBundle();
  const owned = await loadOwnedQuickRunUnit({ name, driver });
  const processEntry = await inspectQuickRunLaunchdEntry({
    driver,
    domain,
    owned,
    ...(settledInspection !== undefined ? { inspection: settledInspection } : {}),
  });
  return {
    action,
    ...(input.noRestart ? { restarted: false } : {}),
    unitPath: plistPath,
    contentSha256: rendered.contentSha256,
    user: input.identity.user,
    group: input.identity.group,
    process: processEntry,
  };
}

/** Restart an owned macOS LaunchAgent via `kickstart -k` or fresh bootstrap. */
export async function restartQuickRunLaunchd(
  driver: DevStandHostDriver,
  owned: OwnedQuickRunUnitFile,
): Promise<RestartQuickRunResult> {
  const domain = await resolveQuickRunLaunchdDomain(driver);
  const isManualBoot = owned.ownership.boot === 'manual';
  await rotateLaunchdLogFile(
    quickRunLaunchdLogPath(driver.launchdLogRoot, owned.ownership.name),
  );
  let settledInspection: LaunchdAgentInspection;
  const rewritten = await signQuickRunLaunchd(driver, owned);
  if (
    rewritten ||
    (await runsEarlierLaunchdDefinition({
      stateRoot: driver.stateRoot,
      label: owned.unit,
      plistPath: owned.path,
      loaded: await inspectQuickRunLaunchdRaw({ driver, domain, label: owned.unit }),
    }))
  ) {
    /* launchd reads a plist only when the job is loaded: a kickstart would run the old command. */
    try {
      await loadAndStartLaunchdAgent({
        stateRoot: driver.stateRoot,
        domain,
        label: owned.unit,
        plistPath: owned.path,
        stopTimeoutMs: owned.ownership.stopTimeoutMs,
        runLaunchctl: driver.runLaunchctl,
        ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
        startNow: isManualBoot,
        disableAtBoot: isManualBoot,
      });
      settledInspection = await settleLaunchdJob(driver, {
        domain,
        label: owned.unit,
        mode: 'bootstrap',
      });
    } catch (error) {
      mapLaunchdRefusal(error);
    }
  } else {
    try {
      const restarted = await restartLaunchdAgent({
        stateRoot: driver.stateRoot,
        domain,
        label: owned.unit,
        plistPath: owned.path,
        runLaunchctl: driver.runLaunchctl,
        ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
        disableAtBoot: isManualBoot,
      });
      settledInspection = await settleLaunchdJob(driver, {
        domain,
        label: owned.unit,
        mode: restarted.mode === 'kickstarted' ? 'kickstart' : 'bootstrap',
        previousPid: restarted.previousPid ?? null,
        previousRuns: restarted.previousRuns ?? null,
        timeoutMs: Math.max(5_000, owned.ownership.stopTimeoutMs + 5_000),
      });
    } catch (error) {
      mapLaunchdRefusal(error);
    }
  }
  if (owned.ownership.readinessUrl !== undefined) {
    await waitForQuickRunReadiness({
      name: owned.ownership.name,
      unit: owned.unit,
      readinessUrl: owned.ownership.readinessUrl,
      driver,
      inspectState: async () =>
        launchdSnapshotToUnitSnapshot(
          owned.unit,
          owned.path,
          true,
          await inspectQuickRunLaunchdRaw({ driver, domain, label: owned.unit }),
          'service',
        ),
    });
    settledInspection = await inspectQuickRunLaunchdRaw({
      driver,
      domain,
      label: owned.unit,
    });
  }
  await driver.retirePreviousBundle();
  const processEntry = await inspectQuickRunLaunchdEntry({
    driver,
    domain,
    owned,
    inspection: settledInspection,
  });
  return {
    name: owned.ownership.name,
    unit: owned.unit,
    process: processEntry,
  };
}

/** Stop an owned macOS LaunchAgent via `bootout`, leaving the `.plist` intact on disk. */
export async function stopQuickRunLaunchd(
  driver: DevStandHostDriver,
  owned: OwnedQuickRunUnitFile,
  options?: { persist?: boolean },
): Promise<StopQuickRunResult> {
  const domain = await resolveQuickRunLaunchdDomain(driver);
  const before = await inspectQuickRunLaunchdRaw({ driver, domain, label: owned.unit });
  const wasActive = isSystemdUnitActive(
    launchdSnapshotToUnitSnapshot(owned.unit, owned.path, true, before, 'service'),
  );
  try {
    await stopLaunchdAgent({
      domain,
      label: owned.unit,
      plistPath: owned.path,
      stopTimeoutMs: owned.ownership.stopTimeoutMs,
      runLaunchctl: driver.runLaunchctl,
      ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
    });
    if (options?.persist) {
      requireLaunchctlZero(
        await driver.runLaunchctl(['disable', `${domain}/${owned.unit}`]),
        `launchctl disable ${domain}/${owned.unit}`,
      );
    }
  } catch (error) {
    mapLaunchdRefusal(error);
  }
  const processEntry = await inspectQuickRunLaunchdEntry({ driver, domain, owned });
  return {
    name: owned.ownership.name,
    unit: owned.unit,
    wasActive,
    ...(options?.persist ? { persistedOffAtBoot: true } : {}),
    process: processEntry,
  };
}

/** Stop and unlink an owned macOS LaunchAgent `.plist`. */
export async function deleteQuickRunLaunchd(
  driver: DevStandHostDriver,
  owned: OwnedQuickRunUnitFile,
): Promise<DeleteQuickRunResult> {
  const domain = await resolveQuickRunLaunchdDomain(driver);
  const before = await inspectQuickRunLaunchdRaw({ driver, domain, label: owned.unit });
  const wasActive = isSystemdUnitActive(
    launchdSnapshotToUnitSnapshot(owned.unit, owned.path, true, before, 'service'),
  );
  try {
    await stopLaunchdAgent({
      domain,
      label: owned.unit,
      plistPath: owned.path,
      stopTimeoutMs: owned.ownership.stopTimeoutMs,
      runLaunchctl: driver.runLaunchctl,
      ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
    });
  } catch (error) {
    mapLaunchdRefusal(error);
  }
  await orNullWhenAbsent(() => unlink(owned.path));
  await removeJobNames([owned.unit], { home: driver.homeDir });
  await removeLaunchdProcessLogs(
    quickRunLaunchdLogPath(driver.launchdLogRoot, owned.ownership.name),
  );
  return {
    name: owned.ownership.name,
    unit: owned.unit,
    unitPath: owned.path,
    wasActive,
  };
}
