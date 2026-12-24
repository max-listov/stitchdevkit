import { isLaunchdStartingState, parseLaunchctlPrint } from 'stitchkit/service-host';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { runTerminalCommand } from '../../../src/terminal-command.ts';
import type { DevStandSystemdUnitSnapshot } from '../dev-stand/host-driver.ts';
import { startedAtFromTimestamp } from '../runtime/driver/start-time.ts';
import { processTreeResidentBytes } from '../system/process-tree-memory.ts';
import {
  LAUNCHD_PROCESS_LOG_MAX_BACKUPS,
  readBoundedLogFileTail,
} from './launchd-log-rotation.ts';
import {
  LAUNCHCTL_NO_SUCH_SERVICE,
  type LaunchctlRunner,
  LaunchdAgentRefusal,
  requireLaunchctlZero,
  runLaunchctlCommand,
} from './launchd-managed-agent.ts';

const DEFAULT_PS_TIMEOUT_MS = 2_000;
const DEFAULT_LOG_TAIL_MAX_BYTES = 512 * 1024;
const DEFAULT_LAUNCHD_START_SETTLE_TIMEOUT_MS = 5_000;
const DEFAULT_LAUNCHD_START_SETTLE_POLL_MS = 50;
const MACOS_PS_BINARY = '/bin/ps';
const MACOS_TAIL_BINARY = '/usr/bin/tail';

/** Best-effort live process metrics sampled on macOS; unavailable metrics are always `null`. */
export interface LaunchdProcessMetrics {
  readonly memoryCurrentBytes: number | null;
  readonly startedAt: string | null;
  readonly cpuUsageNSec: number | null;
}

/** Combined live inspection of one LaunchAgent job from `launchctl print` and process metrics. */
export interface LaunchdAgentInspection {
  readonly loaded: boolean;
  readonly state: string | null;
  readonly jobState: string | null;
  readonly pid: number | null;
  readonly runs?: number | null;
  readonly lastExitCode: number | null;
  readonly lastExitCodeRaw: string | null;
  readonly lastTerminatingSignal?: string | null;
  readonly plistPath: string | null;
  /** What launchd starts, as it loaded it; the plist may say otherwise by now. */
  readonly program?: string | null;
  readonly arguments?: readonly string[];
  readonly memoryCurrentBytes: number | null;
  readonly startedAt: string | null;
  readonly cpuUsageNSec: number | null;
}

function parsePsCpuTimeToNSec(raw: string): number | null {
  const withDays = /^(\d+)-(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/u.exec(raw);
  if (withDays !== null) {
    const days = Number(withDays[1]);
    const hours = Number(withDays[2]);
    const minutes = Number(withDays[3]);
    const seconds = Number(withDays[4]);
    if (hours >= 24 || minutes >= 60 || seconds >= 60) return null;
    const ns = Math.round(
      (days * 86_400 + hours * 3_600 + minutes * 60 + seconds) * 1_000_000_000,
    );
    return Number.isSafeInteger(ns) && ns >= 0 ? ns : null;
  }
  const withHours = /^(\d+):(\d{1,2}):(\d{1,2}(?:\.\d+)?)$/u.exec(raw);
  if (withHours !== null) {
    const hours = Number(withHours[1]);
    const minutes = Number(withHours[2]);
    const seconds = Number(withHours[3]);
    if (minutes >= 60 || seconds >= 60) return null;
    const ns = Math.round((hours * 3_600 + minutes * 60 + seconds) * 1_000_000_000);
    return Number.isSafeInteger(ns) && ns >= 0 ? ns : null;
  }
  const withMinutes = /^(\d+):(\d{1,2}(?:\.\d+)?)$/u.exec(raw);
  if (withMinutes !== null) {
    const minutes = Number(withMinutes[1]);
    const seconds = Number(withMinutes[2]);
    if (seconds >= 60) return null;
    const ns = Math.round((minutes * 60 + seconds) * 1_000_000_000);
    return Number.isSafeInteger(ns) && ns >= 0 ? ns : null;
  }
  return null;
}

/** Parse one line of `LC_ALL=C TZ=UTC /bin/ps -o lstart=,time= -p <pid>` output. */
export function parsePsMetricsOutput(stdout: string): {
  readonly startedAt: string | null;
  readonly cpuUsageNSec: number | null;
} {
  const firstLine = stdout
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (firstLine === undefined) {
    return { startedAt: null, cpuUsageNSec: null };
  }
  const match =
    /^([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\S+)$/u.exec(
      firstLine,
    );
  if (match?.[1] === undefined || match[2] === undefined) {
    return { startedAt: null, cpuUsageNSec: null };
  }
  return {
    startedAt: startedAtFromTimestamp(`${match[1]} UTC`),
    cpuUsageNSec: parsePsCpuTimeToNSec(match[2]),
  };
}

/** Sample live RSS memory, start timestamp, and CPU time for a Darwin process rooted at `pid`. */
export async function readLaunchdProcessMetrics(
  pid: number,
): Promise<LaunchdProcessMetrics> {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    return { memoryCurrentBytes: null, startedAt: null, cpuUsageNSec: null };
  }
  const [memoryCurrentBytes, psMetrics] = await Promise.all([
    (async (): Promise<number | null> => {
      try {
        const byRoot = await processTreeResidentBytes(new Set([pid]), {
          platform: 'darwin',
        });
        return byRoot.get(pid) ?? null;
      } catch {
        // tolerates: process may exit or `ps` may fail while sampling; report null, never 0.
        return null;
      }
    })(),
    (async (): Promise<{
      readonly startedAt: string | null;
      readonly cpuUsageNSec: number | null;
    }> => {
      try {
        const outcome = await runFiniteCommand({
          argv: [MACOS_PS_BINARY, '-o', 'lstart=,time=', '-p', String(pid)],
          environment: { declared: { LC_ALL: 'C', TZ: 'UTC' } },
          descendants: 'terminate-after-leader',
          output: { capture: { maxBytes: 64 * 1024 } },
          timeoutMs: DEFAULT_PS_TIMEOUT_MS,
        });
        if (outcome.exitCode !== 0) {
          return { startedAt: null, cpuUsageNSec: null };
        }
        return parsePsMetricsOutput(
          commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
        );
      } catch {
        // tolerates: `ps` failure leaves start time and CPU usage unavailable as null, never 0.
        return { startedAt: null, cpuUsageNSec: null };
      }
    })(),
  ]);
  return {
    memoryCurrentBytes,
    startedAt: psMetrics.startedAt,
    cpuUsageNSec: psMetrics.cpuUsageNSec,
  };
}

/** Inspect one LaunchAgent job via `launchctl print` and optional live process metrics. */
export async function inspectLaunchdAgent(input: {
  readonly domain: string;
  readonly label: string;
  readonly runLaunchctl?: LaunchctlRunner;
  readonly readProcessMetrics?: (pid: number) => Promise<LaunchdProcessMetrics>;
}): Promise<LaunchdAgentInspection> {
  const runLaunchctl = input.runLaunchctl ?? runLaunchctlCommand;
  const service = `${input.domain}/${input.label}`;
  const outcome = await runLaunchctl(['print', service]);
  if (outcome.exitCode === LAUNCHCTL_NO_SUCH_SERVICE) {
    return {
      loaded: false,
      state: null,
      jobState: null,
      pid: null,
      runs: null,
      lastExitCode: null,
      lastExitCodeRaw: null,
      lastTerminatingSignal: null,
      plistPath: null,
      memoryCurrentBytes: null,
      startedAt: null,
      cpuUsageNSec: null,
    };
  }
  requireLaunchctlZero(outcome, `launchctl print ${service}`);
  const stdout = commandText(outcome, 'stdout', { trim: false, invalid: 'replace' });
  const parsed = parseLaunchctlPrint(stdout);
  const metrics: LaunchdProcessMetrics =
    parsed.pid !== null
      ? await (input.readProcessMetrics ?? readLaunchdProcessMetrics)(parsed.pid)
      : { memoryCurrentBytes: null, startedAt: null, cpuUsageNSec: null };

  return {
    loaded: true,
    state: parsed.state,
    jobState: parsed.jobState,
    pid: parsed.pid,
    runs: parsed.runs,
    lastExitCode: parsed.lastExitCode,
    lastExitCodeRaw: parsed.lastExitCodeRaw,
    lastTerminatingSignal: parsed.lastTerminatingSignal,
    plistPath: parsed.path,
    program: parsed.program,
    arguments: parsed.arguments,
    memoryCurrentBytes: metrics.memoryCurrentBytes,
    startedAt: metrics.startedAt,
    cpuUsageNSec: metrics.cpuUsageNSec,
  };
}

/**
 * Parse `launchctl print-disabled <domain>` output into a map from service label to whether
 * launchd has disabled automatic launch (`true` = disabled, `false` = explicitly enabled).
 * Handles both modern (`disabled`/`enabled`) and legacy (`true`/`false`) macOS formats.
 */
export function parseLaunchctlDisabledMap(stdout: string): Map<string, boolean> {
  const result = new Map<string, boolean>();
  for (const rawLine of stdout.split('\n')) {
    const match = /^\s*"([^"]+)"\s*=>\s*(disabled|enabled|true|false)\s*$/u.exec(rawLine);
    if (match?.[1] === undefined || match[2] === undefined) continue;
    const state = match[2];
    result.set(match[1], state === 'disabled' || state === 'true');
  }
  return result;
}

/**
 * Query `launchctl print-disabled <domain>` once for all services in `domain`.
 * Returns `null` when `launchctl` fails or exits non-zero so callers report `'unknown'` honestly
 * instead of fabricating `'enabled'`.
 */
export async function queryLaunchdDisabledMap(input: {
  readonly domain: string;
  readonly runLaunchctl?: LaunchctlRunner;
}): Promise<Map<string, boolean> | null> {
  const runLaunchctl = input.runLaunchctl ?? runLaunchctlCommand;
  try {
    const outcome = await runLaunchctl(['print-disabled', input.domain]);
    if (outcome.exitCode !== 0) return null;
    return parseLaunchctlDisabledMap(
      commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
    );
  } catch {
    // tolerates: failing `launchctl print-disabled` leaves boot enablement unknown rather than crashing status.
    return null;
  }
}

/** Map a LaunchAgent inspection honestly into `DevStandSystemdUnitSnapshot`. */
export function launchdSnapshotToUnitSnapshot(
  unit: string,
  plistPath: string,
  plistExists: boolean,
  inspection: LaunchdAgentInspection,
  kind: 'service' | 'job' | 'scheduled' = 'service',
): DevStandSystemdUnitSnapshot {
  const loadState = plistExists || inspection.loaded ? 'loaded' : 'not-found';
  const fragmentPath = inspection.plistPath ?? (plistExists ? plistPath : '');
  let activeState = 'inactive';
  let subState = 'dead';
  let result: string | undefined;

  if (inspection.loaded) {
    if (inspection.state === 'running') {
      activeState = 'active';
      subState = 'running';
      result = 'success';
    } else if (isLaunchdStartingState(inspection.state)) {
      activeState = 'activating';
      subState = 'start';
    } else if (inspection.jobState === 'spawn failed') {
      activeState = 'failed';
      subState = 'failed';
      result = 'exit-code';
    } else if (
      inspection.lastTerminatingSignal !== undefined &&
      inspection.lastTerminatingSignal !== null
    ) {
      activeState = 'failed';
      subState = 'failed';
      result = 'signal';
    } else if (inspection.lastExitCode !== null && inspection.lastExitCode !== 0) {
      activeState = 'failed';
      subState = 'failed';
      result = 'exit-code';
    } else if (inspection.lastExitCode === 0) {
      if (kind === 'job') {
        activeState = 'active';
        subState = 'exited';
        result = 'success';
      } else {
        activeState = 'inactive';
        subState = 'dead';
        result = 'success';
      }
    } else {
      activeState = 'inactive';
      subState = inspection.state ?? 'dead';
    }
  }

  return {
    unit,
    loadState,
    activeState,
    subState,
    fragmentPath,
    mainPid: inspection.pid,
    memoryCurrentBytes: inspection.memoryCurrentBytes,
    ...(result !== undefined ? { result } : {}),
  };
}

/** Options for settling a freshly bootstrapped or kickstarted macOS LaunchAgent. */
interface WaitForLaunchdStartSettlementInput {
  readonly domain: string;
  readonly label: string;
  readonly mode: 'bootstrap' | 'kickstart';
  readonly previousPid?: number | null;
  readonly previousRuns?: number | null;
  readonly runLaunchctl?: LaunchctlRunner;
  readonly readProcessMetrics?: (pid: number) => Promise<LaunchdProcessMetrics>;
  readonly now?: () => Date;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
}

function isLaunchdStartStillSettling(
  inspection: LaunchdAgentInspection,
  input: Pick<
    WaitForLaunchdStartSettlementInput,
    'mode' | 'previousPid' | 'previousRuns'
  >,
): boolean {
  if (!inspection.loaded) return false;
  if (inspection.jobState === 'spawn failed') return false;

  const terminatingSignal = inspection.lastTerminatingSignal ?? null;

  if (input.mode === 'bootstrap') {
    if (inspection.state === 'running') return false;
    if (isLaunchdStartingState(inspection.state)) return true;
    if (terminatingSignal !== null || inspection.lastExitCode !== null) return false;
    return true;
  }

  const previousRuns = input.previousRuns ?? null;
  const currentRuns = inspection.runs ?? null;
  const hasRunCounters = previousRuns !== null && currentRuns !== null;
  if (hasRunCounters) {
    if (currentRuns <= previousRuns) return true;
    if (inspection.state === 'running') return false;
    if (isLaunchdStartingState(inspection.state)) return true;
    if (
      inspection.pid !== null &&
      inspection.pid !== (input.previousPid ?? null) &&
      terminatingSignal === null &&
      (inspection.lastExitCode === null || inspection.lastExitCode === 0)
    ) {
      return true;
    }
    return false;
  }

  if (inspection.state === 'running') return false;
  if (isLaunchdStartingState(inspection.state)) return true;
  if (inspection.lastExitCode !== null && inspection.lastExitCode !== 0) return false;
  if (terminatingSignal !== null) {
    return (
      inspection.state === 'not running' &&
      /^Terminated:\s*15$/u.test(terminatingSignal.trim())
    );
  }
  return inspection.state === 'not running' || inspection.state === null;
}

/**
 * Poll `launchctl print` across macOS `launchd`'s short asynchronous startup window after
 * `bootstrap` (`RunAtLoad`) or `kickstart -k` so `xpcproxy`, `spawn scheduled`, and brief
 * `not running` handoffs settle into `running`, while genuine crashes fail fast immediately.
 */
export async function waitForLaunchdStartSettlement(
  input: WaitForLaunchdStartSettlementInput,
): Promise<LaunchdAgentInspection> {
  const nowMs = () => (input.now ?? (() => new Date()))().getTime();
  const sleep = input.sleep ?? ((ms: number) => Bun.sleep(ms));
  const timeoutMs = Math.max(
    0,
    input.timeoutMs ?? DEFAULT_LAUNCHD_START_SETTLE_TIMEOUT_MS,
  );
  const pollIntervalMs = Math.max(
    1,
    input.pollIntervalMs ?? DEFAULT_LAUNCHD_START_SETTLE_POLL_MS,
  );
  const maxPolls = Math.max(1, Math.ceil(timeoutMs / pollIntervalMs) + 1);
  const deadline = nowMs() + timeoutMs;

  let inspection = await inspectLaunchdAgent({
    domain: input.domain,
    label: input.label,
    ...(input.runLaunchctl !== undefined ? { runLaunchctl: input.runLaunchctl } : {}),
    ...(input.readProcessMetrics !== undefined
      ? { readProcessMetrics: input.readProcessMetrics }
      : {}),
  });

  for (let poll = 1; poll < maxPolls; poll += 1) {
    if (!isLaunchdStartStillSettling(inspection, input)) {
      return inspection;
    }
    const remaining = deadline - nowMs();
    if (remaining <= 0) {
      return inspection;
    }
    await sleep(Math.min(pollIntervalMs, remaining));
    inspection = await inspectLaunchdAgent({
      domain: input.domain,
      label: input.label,
      ...(input.runLaunchctl !== undefined ? { runLaunchctl: input.runLaunchctl } : {}),
      ...(input.readProcessMetrics !== undefined
        ? { readProcessMetrics: input.readProcessMetrics }
        : {}),
    });
  }

  return inspection;
}

/**
 * Read up to `lines` trailing lines from a LaunchAgent log file within a bounded tail window,
 * backfilling from rotated `.1`..`.N` generations when the active file holds fewer lines.
 * Returns `''` cleanly when the active log file does not yet exist; refuses symlinks and non-regular files.
 */
export async function readLaunchdLogTail(
  logPath: string,
  lines: number,
  maxBytes: number = DEFAULT_LOG_TAIL_MAX_BYTES,
): Promise<string> {
  if (!Number.isFinite(lines) || lines <= 0) return '';
  const targetLines = Math.trunc(lines);
  let remainingBytes = Math.max(1, Math.trunc(maxBytes));
  const active = await readBoundedLogFileTail(logPath, remainingBytes);
  if (active.status === 'absent') return '';
  if (active.status === 'refused') {
    throw new LaunchdAgentRefusal('launchd-command-failed', active.detail, {
      ...(active.cause !== undefined ? { cause: active.cause } : {}),
    });
  }
  remainingBytes -= active.bytesRead;
  let collected = active.lines;
  let hasTrailingNewline = active.hasTrailingNewline;
  let sawContent = active.bytesRead > 0;
  if (!active.truncated && collected.length < targetLines && remainingBytes > 0) {
    for (let index = 1; index <= LAUNCHD_PROCESS_LOG_MAX_BACKUPS; index += 1) {
      const backup = await readBoundedLogFileTail(`${logPath}.${index}`, remainingBytes);
      if (backup.status !== 'ok') break;
      remainingBytes -= backup.bytesRead;
      if (backup.bytesRead > 0) {
        if (!sawContent) {
          hasTrailingNewline = backup.hasTrailingNewline;
          sawContent = true;
        }
        collected = [...backup.lines, ...collected];
      }
      if (backup.truncated || collected.length >= targetLines || remainingBytes <= 0)
        break;
    }
  }
  if (collected.length === 0) return '';
  return `${collected.slice(-targetLines).join('\n')}${hasTrailingNewline ? '\n' : ''}`;
}

/** Stream live LaunchAgent log files in the operator's terminal via `/usr/bin/tail -F`. */
export async function followLaunchdLogFiles(
  logPaths: readonly string[],
  lines: number,
): Promise<number> {
  if (logPaths.length === 0) return 0;
  const count = Math.max(0, Math.trunc(lines));
  return await runTerminalCommand({
    argv: [MACOS_TAIL_BINARY, '-n', String(count), '-F', ...logPaths],
    environment: 'ambient',
  });
}
