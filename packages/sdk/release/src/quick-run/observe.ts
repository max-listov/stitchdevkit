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
import {
  LaunchdAgentRefusal,
  resolveLaunchdUserDomain,
} from '../supervisor/launchd-managed-agent.ts';
import {
  inspectLaunchdAgent,
  type LaunchdAgentInspection,
  launchdSnapshotToUnitSnapshot,
  readLaunchdLogTail,
} from '../supervisor/launchd-managed-inspect.ts';
import {
  LaunchdPlistRefusal,
  quickRunLaunchdLabel,
  quickRunLaunchdPlistFilename,
} from '../supervisor/launchd-managed-plist.ts';
import {
  assertQuickRunName,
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
}

/** Result of `logsQuickRun`. */
interface LogsQuickRunResult {
  name: string;
  unit: string;
  followed: boolean;
  exitCode: number;
  output: string;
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
}): QuickRunStatusEntry {
  const { ownership, snapshot } = input;
  return {
    name: ownership.name,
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
  };
}

/** Inspect one owned macOS quick-run LaunchAgent and project it into `QuickRunStatusEntry`. */
export async function inspectQuickRunLaunchdEntry(input: {
  driver: DevStandHostDriver;
  domain: string;
  owned: OwnedQuickRunUnitFile;
  inspection?: LaunchdAgentInspection;
}): Promise<QuickRunStatusEntry> {
  const inspection =
    input.inspection ??
    (await inspectQuickRunLaunchdRaw({
      driver: input.driver,
      domain: input.domain,
      label: input.owned.unit,
    }));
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
    enabledState: 'enabled',
    ...(input.owned.logPath !== undefined ? { logPath: input.owned.logPath } : {}),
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
        `quick-run process "${name}" (${label}) is not installed in ${input.driver.launchdAgentsDir}`,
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
      `quick-run process "${name}" (${unit}) is not installed in ${input.driver.systemdUnitDir}`,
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
    return await Promise.all(
      owned.map((entry) => inspectQuickRunLaunchdEntry({ driver, domain, owned: entry })),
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

/** Read or follow logs for one named quick-run process (journald on Linux, log file on macOS). */
export async function logsQuickRun(input: {
  name: string;
  lines?: number;
  follow?: boolean;
  driver?: DevStandHostDriver;
}): Promise<LogsQuickRunResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunSupportedHost(driver, 'logs');
  const lines = input.lines ?? 100;
  if (!Number.isSafeInteger(lines) || lines < 1 || lines > 10_000) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `--lines must be an integer between 1 and 10000: ${lines}`,
    );
  }
  const owned = await loadOwnedQuickRunUnit({
    name: input.name,
    driver,
  });
  if (driver.platform === 'darwin') {
    const logPath =
      owned.logPath ??
      quickRunLaunchdLogPath(driver.launchdLogRoot, owned.ownership.name);
    if (input.follow) {
      const exitCode = await driver.followLogFiles([logPath], lines);
      return {
        name: owned.ownership.name,
        unit: owned.unit,
        followed: true,
        exitCode,
        output: '',
      };
    }
    let output: string;
    try {
      output = await readLaunchdLogTail(logPath, lines);
    } catch (error) {
      mapLaunchdRefusal(error);
    }
    return {
      name: owned.ownership.name,
      unit: owned.unit,
      followed: false,
      exitCode: 0,
      output,
    };
  }
  const unitArgs = ['-u', owned.unit];
  if (input.follow) {
    const exitCode = await driver.runJournalctlFollow([
      '-n',
      String(lines),
      '-f',
      ...unitArgs,
    ]);
    return {
      name: owned.ownership.name,
      unit: owned.unit,
      followed: true,
      exitCode,
      output: '',
    };
  }
  const outcome = await driver.runJournalctlCapture(['-n', String(lines), ...unitArgs]);
  requireQuickRunSystemctlZero(outcome, `journalctl -u ${owned.unit}`);
  return {
    name: owned.ownership.name,
    unit: owned.unit,
    followed: false,
    exitCode: 0,
    output: commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
  };
}
