import {
  type SystemdManagedPolicy,
  systemdMemoryHighBytes,
} from '../contract/systemd-policy.ts';
import { scalarProperty } from '../foreign-text/systemctl.ts';
import type { HostAppsSystemdObservation } from './driver-contract.ts';

export function nullableInteger(value: string | undefined): number | null {
  if (
    value === undefined ||
    value === '' ||
    value === '[not set]' ||
    value === 'infinity'
  ) {
    return null;
  }
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
}

const UINT64_MAX = 18_446_744_073_709_551_615n;

function nullableUint64(value: string | undefined): bigint | null {
  if (!value || !/^(0|[1-9]\d{0,19})$/.test(value)) return null;
  const parsed = BigInt(value);
  return parsed <= UINT64_MAX ? parsed : null;
}

function systemdDurationMultiplier(unit: string): number | null {
  switch (unit) {
    case 'us':
      return 1;
    case 'ms':
      return 1_000;
    case 's':
      return 1_000_000;
    case 'min':
      return 60_000_000;
    case 'h':
      return 3_600_000_000;
    case 'd':
      return 86_400_000_000;
    case 'w':
      return 604_800_000_000;
    case 'month':
      return 2_629_800_000_000;
    case 'y':
      return 31_557_600_000_000;
    default:
      return null;
  }
}

/** Normalize systemd's canonical timespan rendering to an exact microsecond count. */
export function systemdDurationUsec(value: string | undefined): number | null {
  const numeric = nullableInteger(value);
  if (numeric !== null) return numeric;
  if (!value || value === 'infinity') return null;

  const terms = value.trim().split(/\s+/);
  if (terms.length === 0 || terms.length > 8) return null;
  let total = 0;
  for (const term of terms) {
    const match = /^(\d+(?:\.\d+)?)(us|ms|s|min|h|d|w|month|y)$/.exec(term);
    const amountText = match?.[1];
    const unit = match?.[2];
    if (!amountText || !unit) return null;
    const multiplier = systemdDurationMultiplier(unit);
    const amount = Number(amountText);
    if (multiplier === null || !Number.isFinite(amount)) return null;
    const microseconds = amount * multiplier;
    if (!Number.isSafeInteger(microseconds) || microseconds < 0) return null;
    total += microseconds;
    if (!Number.isSafeInteger(total)) return null;
  }
  return total;
}

export function systemdManagedPolicyMatches(input: {
  memoryLimitBytes: number;
  memoryHighBytes: number | null;
  memorySwapLimitBytes: number | null | undefined;
  tasksMax: number | null | undefined;
  oomPolicy: string | undefined;
  killMode: string | undefined;
  restart: string | undefined;
  restartDelayMs: number | null | undefined;
  startLimitIntervalMs: number | null | undefined;
  startLimitBurst: number | null | undefined;
  policy: SystemdManagedPolicy;
}): boolean {
  return (
    input.memoryHighBytes ===
      systemdMemoryHighBytes(input.policy.memoryHigh, input.memoryLimitBytes) &&
    input.policy.memorySwap === 'disabled' &&
    input.memorySwapLimitBytes === 0 &&
    input.tasksMax === input.policy.tasksMax &&
    input.oomPolicy === input.policy.oomPolicy &&
    input.killMode === input.policy.killMode &&
    input.restart === input.policy.restart.condition &&
    input.restartDelayMs === input.policy.restart.delayMs &&
    input.startLimitIntervalMs === input.policy.startLimit.intervalMs &&
    input.startLimitBurst === input.policy.startLimit.burst
  );
}

export const SYSTEMD_OBSERVATION_PROPERTIES = [
  'Id',
  'LoadState',
  'ActiveState',
  'SubState',
  'Result',
  'MainPID',
  'InvocationID',
  'NRestarts',
  'ActiveEnterTimestampMonotonic',
  'CPUUsageNSec',
  'MemoryCurrent',
  'MemoryPeak',
  'MemoryHigh',
  'MemoryMax',
  'MemorySwapMax',
  'CPUQuotaPerSecUSec',
  'TasksCurrent',
  'TasksMax',
  'OOMPolicy',
  'KillMode',
  'Restart',
  'RestartUSec',
  'StartLimitIntervalUSec',
  'StartLimitBurst',
  'WorkingDirectory',
];

export function systemdObservation(
  unit: string,
  fields: Map<string, string[]>,
): HostAppsSystemdObservation {
  const observedUnit = scalarProperty(fields, 'Id');
  if (observedUnit && observedUnit !== unit) {
    throw new Error('systemd returned a different unit');
  }
  const cpuQuotaUsec = systemdDurationUsec(scalarProperty(fields, 'CPUQuotaPerSecUSec'));
  const restartUsec = systemdDurationUsec(scalarProperty(fields, 'RestartUSec'));
  const startLimitUsec = systemdDurationUsec(
    scalarProperty(fields, 'StartLimitIntervalUSec'),
  );
  return {
    unit,
    loadState: scalarProperty(fields, 'LoadState') ?? 'unknown',
    activeState: scalarProperty(fields, 'ActiveState') ?? 'unknown',
    subState: scalarProperty(fields, 'SubState') ?? 'unknown',
    result: scalarProperty(fields, 'Result') ?? 'unknown',
    pid: nullableInteger(scalarProperty(fields, 'MainPID')),
    ...(scalarProperty(fields, 'InvocationID')?.match(/^[0-9a-f]{32}$/)
      ? { invocationId: scalarProperty(fields, 'InvocationID') }
      : {}),
    restarts: nullableInteger(scalarProperty(fields, 'NRestarts')),
    activeEnterTimestampMonotonic: nullableInteger(
      scalarProperty(fields, 'ActiveEnterTimestampMonotonic'),
    ),
    cpuUsageNSec: nullableUint64(scalarProperty(fields, 'CPUUsageNSec')),
    memoryCurrentBytes: nullableInteger(scalarProperty(fields, 'MemoryCurrent')),
    memoryPeakBytes: nullableInteger(scalarProperty(fields, 'MemoryPeak')),
    memoryHighBytes: nullableInteger(scalarProperty(fields, 'MemoryHigh')),
    memoryLimitBytes: nullableInteger(scalarProperty(fields, 'MemoryMax')),
    memorySwapLimitBytes: nullableInteger(scalarProperty(fields, 'MemorySwapMax')),
    cpuQuotaPercent: cpuQuotaUsec === null ? null : cpuQuotaUsec / 10_000,
    tasksCurrent: nullableInteger(scalarProperty(fields, 'TasksCurrent')),
    tasksMax: nullableInteger(scalarProperty(fields, 'TasksMax')),
    oomPolicy: scalarProperty(fields, 'OOMPolicy') ?? 'unknown',
    killMode: scalarProperty(fields, 'KillMode') ?? 'unknown',
    restart: scalarProperty(fields, 'Restart') ?? 'unknown',
    workingDirectory: scalarProperty(fields, 'WorkingDirectory') ?? null,
    restartDelayMs: restartUsec === null ? null : restartUsec / 1_000,
    startLimitIntervalMs:
      startLimitUsec === null ? null : Math.round(startLimitUsec / 1_000),
    startLimitBurst: nullableInteger(scalarProperty(fields, 'StartLimitBurst')),
  };
}

export function systemdEffectiveBindingMatches(input: {
  execStart: string;
  environmentFiles: readonly string[];
  executable: string;
  environmentFile: string;
  projectEnvironmentFile?: string;
}): boolean {
  const executablePaths = [...input.execStart.matchAll(/(?:^|[;{ ])path=([^ ;}]+)/g)].map(
    (match) => match[1],
  );
  const environmentPaths = input.environmentFiles.flatMap((property) =>
    [...property.matchAll(/(?:^|\s)(-?\/[^\s;]+)/g)].map((match) =>
      match[1]?.replace(/^-/, ''),
    ),
  );
  return (
    executablePaths.length === 1 &&
    executablePaths[0] === input.executable &&
    environmentPaths.length === (input.projectEnvironmentFile ? 2 : 1) &&
    (input.projectEnvironmentFile === undefined ||
      environmentPaths[0] === input.projectEnvironmentFile) &&
    environmentPaths.at(-1) === input.environmentFile
  );
}
