import path from 'node:path';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { type CommandOutcome, commandText } from '../../../src/command.ts';
import { DevStandRunnerRefusal } from '../dev-stand/contract.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
  type DevStandSystemdUnitSnapshot,
  requireSystemctlZero,
} from '../dev-stand/host-driver.ts';
import { readBoundedRegularFileNoFollow } from '../dev-stand/ownership.ts';
import type { DevStandBootPolicy } from '../dev-stand/platform-schemas.ts';
import { runsEarlierLaunchdDefinition } from '../supervisor/launchd-loaded-definition.ts';
import {
  LaunchdAgentRefusal,
  resolveLaunchdUserDomain,
} from '../supervisor/launchd-managed-agent.ts';
import {
  inspectLaunchdAgent,
  type LaunchdAgentInspection,
  launchdSnapshotToUnitSnapshot,
  queryLaunchdDisabledMap,
} from '../supervisor/launchd-managed-inspect.ts';
import {
  LaunchdPlistRefusal,
  quickRunLaunchdLabel,
  quickRunLaunchdPlistFilename,
} from '../supervisor/launchd-managed-plist.ts';
import {
  assertQuickRunName,
  DEFAULT_QUICK_RUN_ENVIRONMENT,
  type QuickRunProcessType,
  QuickRunRefusal,
  type QuickRunRestartPolicy,
  quickRunUnitName,
} from './contract.ts';
import {
  type OwnedQuickRunUnitFile,
  type QuickRunOwnershipRecord,
  scanOwnedQuickRunLaunchdAgents,
  scanOwnedQuickRunUnits,
  verifyQuickRunLaunchdOwnership,
  verifyQuickRunOwnership,
} from './ownership.ts';
import { assertQuickRunSupportedHost } from './preflight.ts';

/** Live systemd or launchd and ownership status of one quick-run process. */
export interface QuickRunStatusEntry {
  name: string;
  project?: string;
  environment: string;
  boot: DevStandBootPolicy;
  readinessUrl?: string;
  unit: string;
  cwd: string;
  executable: string;
  args: readonly string[];
  envFile: string | null;
  port: number | null;
  memoryMb: number;
  cpuPercent: number;
  restart: QuickRunRestartPolicy;
  stopTimeoutMs: number;
  processType?: QuickRunProcessType;
  loadState: string;
  activeState: string;
  subState: string;
  enabledState: string;
  mainPid: number | null;
  memoryCurrentBytes: number | null;
  logPath?: string;
  /** macOS: the plist or the signed launcher changed after the process started; a restart applies it. */
  runsEarlierDefinition?: true;
}

/** Canonical log file path for a macOS quick-run LaunchAgent. */
export function quickRunLaunchdLogPath(launchdLogRoot: string, name: string): string {
  return path.join(launchdLogRoot, 'process', `${name}.log`);
}

/** Translate LaunchAgent/plist refusals into typed `QuickRunRefusal` errors. */
export function mapLaunchdRefusal(error: unknown): never {
  if (error instanceof QuickRunRefusal) throw error;
  if (error instanceof LaunchdAgentRefusal) {
    if (error.code === 'launchd-foreign-label') {
      throw new QuickRunRefusal('quick-run-unit-shadows-host-unit', error.message, {
        cause: error,
      });
    }
    throw new QuickRunRefusal('quick-run-command-failed', error.message, {
      cause: error,
    });
  }
  if (error instanceof LaunchdPlistRefusal) {
    if (error.code === 'launchd-env-file-invalid') {
      throw new QuickRunRefusal('quick-run-env-file-unsafe', error.message, {
        cause: error,
      });
    }
    throw new QuickRunRefusal('quick-run-command-failed', error.message, {
      cause: error,
    });
  }
  throw error;
}

/** Resolve the launchd domain target for the current macOS user. */
export async function resolveQuickRunLaunchdDomain(
  driver: DevStandHostDriver,
): Promise<string> {
  const uid = driver.effectiveUid() ?? process.getuid?.() ?? 501;
  try {
    return await resolveLaunchdUserDomain(uid, driver.runLaunchctl);
  } catch (error) {
    mapLaunchdRefusal(error);
  }
}

/** Inspect one LaunchAgent via `launchctl print` and map refusals into `QuickRunRefusal`. */
export async function inspectQuickRunLaunchdRaw(input: {
  driver: DevStandHostDriver;
  domain: string;
  label: string;
}): Promise<LaunchdAgentInspection> {
  try {
    return await inspectLaunchdAgent({
      domain: input.domain,
      label: input.label,
      runLaunchctl: input.driver.runLaunchctl,
      readProcessMetrics: input.driver.readLaunchdProcessMetrics,
    });
  } catch (error) {
    mapLaunchdRefusal(error);
  }
}

const KNOWN_ENABLED_STATES: ReadonlySet<string> = new Set([
  'enabled',
  'enabled-runtime',
  'linked',
  'linked-runtime',
  'masked',
  'masked-runtime',
  'static',
  'indirect',
  'disabled',
  'generated',
  'transient',
  'not-found',
]);

/** Require a zero exit code from `systemctl`/`journalctl` and map refusals to `QuickRunRefusal`. */
export function requireQuickRunSystemctlZero(
  outcome: CommandOutcome,
  label: string,
): void {
  try {
    requireSystemctlZero(outcome, label);
  } catch (error) {
    if (error instanceof DevStandRunnerRefusal) {
      throw new QuickRunRefusal('quick-run-command-failed', error.message, {
        cause: error,
      });
    }
    throw error;
  }
}

/** Query `systemctl is-enabled` for one unit without collapsing errors into `'disabled'`. */
export async function queryUnitEnabledState(
  driver: DevStandHostDriver,
  unit: string,
): Promise<string> {
  const outcome = await driver.runSystemctl(['is-enabled', '--', unit]);
  const text = commandText(outcome, 'stdout', { trim: true, invalid: 'replace' })
    .split('\n')[0]
    ?.trim();
  if (text && KNOWN_ENABLED_STATES.has(text)) return text;
  if (outcome.exitCode === 0) return 'enabled';
  return 'unknown';
}

/** Combine verified quick-run ownership metadata with live systemd or launchd properties. */
export function buildQuickRunStatusEntry(input: {
  unit: string;
  ownership: QuickRunOwnershipRecord;
  snapshot: DevStandSystemdUnitSnapshot | undefined;
  enabledState: string;
  logPath?: string;
  runsEarlierDefinition?: boolean;
}): QuickRunStatusEntry {
  const { ownership, snapshot } = input;
  return {
    name: ownership.name,
    ...(ownership.project !== undefined ? { project: ownership.project } : {}),
    environment: ownership.environment ?? DEFAULT_QUICK_RUN_ENVIRONMENT,
    boot: ownership.boot ?? 'auto',
    ...(ownership.readinessUrl !== undefined
      ? { readinessUrl: ownership.readinessUrl }
      : {}),
    unit: input.unit,
    cwd: ownership.cwd,
    executable: ownership.executable,
    args: ownership.args,
    envFile: ownership.envFile,
    port: ownership.port,
    memoryMb: ownership.memoryMb,
    cpuPercent: ownership.cpuPercent,
    restart: ownership.restart,
    stopTimeoutMs: ownership.stopTimeoutMs,
    ...(ownership.processType !== undefined
      ? { processType: ownership.processType }
      : {}),
    loadState: snapshot?.loadState ?? 'unknown',
    activeState: snapshot?.activeState ?? 'unknown',
    subState: snapshot?.subState ?? 'unknown',
    enabledState: input.enabledState,
    mainPid: snapshot?.mainPid ?? null,
    memoryCurrentBytes: snapshot?.memoryCurrentBytes ?? null,
    ...(input.logPath !== undefined ? { logPath: input.logPath } : {}),
    ...(input.runsEarlierDefinition ? { runsEarlierDefinition: true as const } : {}),
  };
}

/** Compute honest macOS boot enablement from `launchctl print-disabled` and declared `boot`. */
function resolveQuickRunLaunchdEnabledState(
  label: string,
  ownership: QuickRunOwnershipRecord,
  disabledMap: ReadonlyMap<string, boolean> | null,
): string {
  if (disabledMap === null) return 'unknown';
  const override = disabledMap.get(label);
  if (override === true) return 'disabled';
  if (override === false) return 'enabled';
  return ownership.boot === 'manual' ? 'disabled' : 'enabled';
}

/** Inspect one owned macOS quick-run LaunchAgent and project it into `QuickRunStatusEntry`. */
export async function inspectQuickRunLaunchdEntry(input: {
  driver: DevStandHostDriver;
  domain: string;
  owned: OwnedQuickRunUnitFile;
  inspection?: LaunchdAgentInspection;
  disabledMap?: ReadonlyMap<string, boolean> | null;
}): Promise<QuickRunStatusEntry> {
  const [inspection, disabledMap] = await Promise.all([
    input.inspection !== undefined
      ? Promise.resolve(input.inspection)
      : inspectQuickRunLaunchdRaw({
          driver: input.driver,
          domain: input.domain,
          label: input.owned.unit,
        }),
    input.disabledMap !== undefined
      ? Promise.resolve(input.disabledMap)
      : queryLaunchdDisabledMap({
          domain: input.domain,
          runLaunchctl: input.driver.runLaunchctl,
        }),
  ]);
  const snapshot = launchdSnapshotToUnitSnapshot(
    input.owned.unit,
    input.owned.path,
    true,
    inspection,
    'service',
  );
  return buildQuickRunStatusEntry({
    unit: input.owned.unit,
    ownership: input.owned.ownership,
    snapshot,
    enabledState: resolveQuickRunLaunchdEnabledState(
      input.owned.unit,
      input.owned.ownership,
      disabledMap,
    ),
    ...(input.owned.logPath !== undefined ? { logPath: input.owned.logPath } : {}),
    runsEarlierDefinition: await runsEarlierLaunchdDefinition({
      stateRoot: input.driver.stateRoot,
      label: input.owned.unit,
      plistPath: input.owned.path,
      loaded: inspection,
    }),
  });
}

/** Read and verify an owned quick-run unit or LaunchAgent file by name, refusing foreign or missing files. */
export async function loadOwnedQuickRunUnit(input: {
  name: string;
  driver: DevStandHostDriver;
}): Promise<OwnedQuickRunUnitFile> {
  const name = assertQuickRunName(input.name);
  if (input.driver.platform === 'darwin') {
    const label = quickRunLaunchdLabel(name);
    const plistPath = path.join(
      input.driver.launchdAgentsDir,
      quickRunLaunchdPlistFilename(name),
    );
    const read = await readBoundedRegularFileNoFollow(plistPath);
    if (read.status === 'absent') {
      throw new QuickRunRefusal(
        'quick-run-not-found',
        `managed process "${name}" (${label}) is not installed in ${input.driver.launchdAgentsDir}`,
      );
    }
    if (read.status === 'refused') {
      throw new QuickRunRefusal('quick-run-ownership-refused', read.detail);
    }
    const ownership = verifyQuickRunLaunchdOwnership({
      plistPath,
      expectedName: name,
      bytes: read.bytes,
    });
    return {
      unit: label,
      path: plistPath,
      ownership,
      contentSha256: sha256Hex(read.bytes),
      logPath: ownership.logPath,
    };
  }
  const unit = quickRunUnitName(name);
  const unitPath = path.join(input.driver.systemdUnitDir, unit);
  const read = await readBoundedRegularFileNoFollow(unitPath);
  if (read.status === 'absent') {
    throw new QuickRunRefusal(
      'quick-run-not-found',
      `managed process "${name}" (${unit}) is not installed in ${input.driver.systemdUnitDir}`,
    );
  }
  if (read.status === 'refused') {
    throw new QuickRunRefusal('quick-run-ownership-refused', read.detail);
  }
  const ownership = verifyQuickRunOwnership({
    unitPath,
    expectedName: name,
    bytes: read.bytes,
  });
  return {
    unit,
    path: unitPath,
    ownership,
    contentSha256: sha256Hex(read.bytes),
  };
}

/** List every quick-run process owned on this host with its live supervisor state. */
export async function listQuickRuns(
  input: { driver?: DevStandHostDriver } = {},
): Promise<QuickRunStatusEntry[]> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunSupportedHost(driver, 'list');

  if (driver.platform === 'darwin') {
    const owned = await scanOwnedQuickRunLaunchdAgents(driver.launchdAgentsDir);
    if (owned.length === 0) return [];
    const domain = await resolveQuickRunLaunchdDomain(driver);
    const disabledMap = await queryLaunchdDisabledMap({
      domain,
      runLaunchctl: driver.runLaunchctl,
    });
    return await Promise.all(
      owned.map((entry) =>
        inspectQuickRunLaunchdEntry({ driver, domain, owned: entry, disabledMap }),
      ),
    );
  }

  const owned = await scanOwnedQuickRunUnits(driver.systemdUnitDir);
  if (owned.length === 0) return [];
  const units = owned.map((entry) => entry.unit);
  const [snapshots, enabledPairs] = await Promise.all([
    driver.showUnits(units),
    Promise.all(
      units.map(
        async (unit): Promise<[string, string]> => [
          unit,
          await queryUnitEnabledState(driver, unit),
        ],
      ),
    ),
  ]);
  const enabledByUnit = new Map(enabledPairs);
  return owned.map((entry) =>
    buildQuickRunStatusEntry({
      unit: entry.unit,
      ownership: entry.ownership,
      snapshot: snapshots.get(entry.unit),
      enabledState: enabledByUnit.get(entry.unit) ?? 'unknown',
    }),
  );
}

/** Read live supervisor state and ownership details for one named quick-run process. */
export async function statusQuickRun(input: {
  name: string;
  driver?: DevStandHostDriver;
}): Promise<QuickRunStatusEntry> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunSupportedHost(driver, 'status');
  const owned = await loadOwnedQuickRunUnit({
    name: input.name,
    driver,
  });
  if (driver.platform === 'darwin') {
    const domain = await resolveQuickRunLaunchdDomain(driver);
    return await inspectQuickRunLaunchdEntry({ driver, domain, owned });
  }
  const [snapshots, enabledState] = await Promise.all([
    driver.showUnits([owned.unit]),
    queryUnitEnabledState(driver, owned.unit),
  ]);
  return buildQuickRunStatusEntry({
    unit: owned.unit,
    ownership: owned.ownership,
    snapshot: snapshots.get(owned.unit),
    enabledState,
  });
}
