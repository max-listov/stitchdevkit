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
import {
  existingLaunchdOwner,
  launchdCommandOwner,
} from '../supervisor/launchd-application.ts';
import {
  removeLaunchdProcessLogs,
  rotateLaunchdLogFile,
} from '../supervisor/launchd-log-rotation.ts';
import {
  LaunchdAgentRefusal,
  loadAndStartLaunchdAgent,
  restartLaunchdAgent,
  sameLaunchdPlistPath,
  stopLaunchdAgent,
} from '../supervisor/launchd-managed-agent.ts';
import {
  type LaunchdAgentInspection,
  launchdSnapshotToUnitSnapshot,
  waitForLaunchdStartSettlement,
} from '../supervisor/launchd-managed-inspect.ts';
import {
  type ManagedLaunchdLauncher,
  quickRunLaunchdPlistFilename,
} from '../supervisor/launchd-managed-plist.ts';
import { requireConsistentLaunchdJob } from '../supervisor/launchd-signed-launcher.ts';
import {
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

/** Create or update an owned macOS LaunchAgent for a quick-run process and start it. */
export async function startQuickRunLaunchd(input: {
  driver: DevStandHostDriver;
  name: string;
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
  await rotateLaunchdLogFile(rendered.logPath);

  const existingSha =
    existingRead.status === 'present' ? sha256Hex(existingRead.bytes) : null;
  let action: StartQuickRunResult['action'];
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
    action = 'updated';
  } else {
    action = 'unchanged';
  }

  let settledInspection: LaunchdAgentInspection | undefined;
  if (
    action !== 'unchanged' ||
    !before.loaded ||
    (before.state !== 'running' && !isLaunchdStartingState(before.state))
  ) {
    try {
      await loadAndStartLaunchdAgent({
        domain,
        label: rendered.label,
        plistPath,
        stopTimeoutMs: Math.max(
          existingStopTimeoutMs ?? input.stopTimeoutMs,
          input.stopTimeoutMs,
        ),
        runLaunchctl: driver.runLaunchctl,
        ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
        startNow: false,
      });
      settledInspection = await waitForLaunchdStartSettlement({
        domain,
        label: rendered.label,
        mode: 'bootstrap',
        runLaunchctl: driver.runLaunchctl,
        readProcessMetrics: driver.readLaunchdProcessMetrics,
        ...(driver.now !== undefined ? { now: driver.now } : {}),
        ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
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
      settledInspection = await waitForLaunchdStartSettlement({
        domain,
        label: rendered.label,
        mode: 'bootstrap',
        runLaunchctl: driver.runLaunchctl,
        readProcessMetrics: driver.readLaunchdProcessMetrics,
        ...(driver.now !== undefined ? { now: driver.now } : {}),
        ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
      });
    } catch (error) {
      mapLaunchdRefusal(error);
    }
  }

  const owned = await loadOwnedQuickRunUnit({ name, driver });
  const processEntry = await inspectQuickRunLaunchdEntry({
    driver,
    domain,
    owned,
    ...(settledInspection !== undefined ? { inspection: settledInspection } : {}),
  });
  return {
    action,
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
  await rotateLaunchdLogFile(
    quickRunLaunchdLogPath(driver.launchdLogRoot, owned.ownership.name),
  );
  if (await signQuickRunLaunchd(driver, owned)) {
    /* launchd reads a plist only when the job is loaded: a kickstart would run the old command. */
    let migratedInspection: LaunchdAgentInspection;
    try {
      await loadAndStartLaunchdAgent({
        domain,
        label: owned.unit,
        plistPath: owned.path,
        stopTimeoutMs: owned.ownership.stopTimeoutMs,
        runLaunchctl: driver.runLaunchctl,
        ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
        startNow: false,
      });
      migratedInspection = await waitForLaunchdStartSettlement({
        domain,
        label: owned.unit,
        mode: 'bootstrap',
        runLaunchctl: driver.runLaunchctl,
        readProcessMetrics: driver.readLaunchdProcessMetrics,
        ...(driver.now !== undefined ? { now: driver.now } : {}),
        ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
      });
    } catch (error) {
      mapLaunchdRefusal(error);
    }
    return {
      name: owned.ownership.name,
      unit: owned.unit,
      process: await inspectQuickRunLaunchdEntry({
        driver,
        domain,
        owned,
        inspection: migratedInspection,
      }),
    };
  }
  let settledInspection: LaunchdAgentInspection;
  try {
    const restarted = await restartLaunchdAgent({
      domain,
      label: owned.unit,
      plistPath: owned.path,
      runLaunchctl: driver.runLaunchctl,
      ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
    });
    settledInspection = await waitForLaunchdStartSettlement({
      domain,
      label: owned.unit,
      mode: restarted.mode === 'kickstarted' ? 'kickstart' : 'bootstrap',
      previousPid: restarted.previousPid ?? null,
      previousRuns: restarted.previousRuns ?? null,
      runLaunchctl: driver.runLaunchctl,
      readProcessMetrics: driver.readLaunchdProcessMetrics,
      ...(driver.now !== undefined ? { now: driver.now } : {}),
      ...(driver.sleep !== undefined ? { sleep: driver.sleep } : {}),
      timeoutMs: Math.max(5_000, owned.ownership.stopTimeoutMs + 5_000),
    });
  } catch (error) {
    mapLaunchdRefusal(error);
  }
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
  } catch (error) {
    mapLaunchdRefusal(error);
  }
  const processEntry = await inspectQuickRunLaunchdEntry({ driver, domain, owned });
  return {
    name: owned.ownership.name,
    unit: owned.unit,
    wasActive,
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
