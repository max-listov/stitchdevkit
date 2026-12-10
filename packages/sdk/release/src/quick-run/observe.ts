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
  assertQuickRunName,
  QuickRunRefusal,
  type QuickRunRestartPolicy,
  quickRunUnitName,
} from './contract.ts';
import {
  type OwnedQuickRunUnitFile,
  type QuickRunOwnershipRecord,
  scanOwnedQuickRunUnits,
  verifyQuickRunOwnership,
} from './ownership.ts';
import { assertQuickRunLinuxHost } from './preflight.ts';

/** Live systemd and ownership status of one quick-run process. */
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
  loadState: string;
  activeState: string;
  subState: string;
  enabledState: string;
  mainPid: number | null;
  memoryCurrentBytes: number | null;
}

/** Result of `logsQuickRun`. */
export interface LogsQuickRunResult {
  name: string;
  unit: string;
  followed: boolean;
  exitCode: number;
  output: string;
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

/** Combine verified quick-run ownership metadata with live systemd properties. */
export function buildQuickRunStatusEntry(input: {
  unit: string;
  ownership: QuickRunOwnershipRecord;
  snapshot: DevStandSystemdUnitSnapshot | undefined;
  enabledState: string;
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
    loadState: snapshot?.loadState ?? 'unknown',
    activeState: snapshot?.activeState ?? 'unknown',
    subState: snapshot?.subState ?? 'unknown',
    enabledState: input.enabledState,
    mainPid: snapshot?.mainPid ?? null,
    memoryCurrentBytes: snapshot?.memoryCurrentBytes ?? null,
  };
}

/** Read and verify an owned quick-run unit file by process name, refusing foreign or missing units. */
export async function loadOwnedQuickRunUnit(input: {
  name: string;
  systemdUnitDir: string;
}): Promise<OwnedQuickRunUnitFile> {
  const name = assertQuickRunName(input.name);
  const unit = quickRunUnitName(name);
  const unitPath = path.join(input.systemdUnitDir, unit);
  const read = await readBoundedRegularFileNoFollow(unitPath);
  if (read.status === 'absent') {
    throw new QuickRunRefusal(
      'quick-run-not-found',
      `quick-run process "${name}" (${unit}) is not installed in ${input.systemdUnitDir}`,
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

/** List every quick-run process owned on this host with its live systemd state. */
export async function listQuickRuns(
  input: { driver?: DevStandHostDriver } = {},
): Promise<QuickRunStatusEntry[]> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunLinuxHost(driver, 'list');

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

/** Read live systemd state and ownership details for one named quick-run process. */
export async function statusQuickRun(input: {
  name: string;
  driver?: DevStandHostDriver;
}): Promise<QuickRunStatusEntry> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunLinuxHost(driver, 'status');
  const owned = await loadOwnedQuickRunUnit({
    name: input.name,
    systemdUnitDir: driver.systemdUnitDir,
  });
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

/** Read or follow journald logs for one named quick-run process. */
export async function logsQuickRun(input: {
  name: string;
  lines?: number;
  follow?: boolean;
  driver?: DevStandHostDriver;
}): Promise<LogsQuickRunResult> {
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  assertQuickRunLinuxHost(driver, 'logs');
  const lines = input.lines ?? 100;
  if (!Number.isSafeInteger(lines) || lines < 1 || lines > 10_000) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `--lines must be an integer between 1 and 10000: ${lines}`,
    );
  }
  const owned = await loadOwnedQuickRunUnit({
    name: input.name,
    systemdUnitDir: driver.systemdUnitDir,
  });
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
