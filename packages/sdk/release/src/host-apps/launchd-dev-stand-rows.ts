import { isLaunchdStartingState } from 'stitchkit/service-host';
import type { LaunchdAgentInspection } from '../supervisor/launchd-managed-inspect.ts';
import type { HostAppIdentity, HostAppRow, HostMetricEvidence } from './contract.ts';
import {
  DEV_STAND_ZERO_RELEASE_SHA,
  type DevStandProjectPassport,
} from './dev-stand-discovery.ts';
import type { DiscoveredLaunchdDevStandEntry } from './launchd-dev-stand-discovery.ts';
import { evidence, selector, valueEvidence } from './row-projection.ts';

const LAUNCHD_METRIC_SOURCE: HostMetricEvidence['source'] = 'launchd-ps';

interface LaunchdCpuReading {
  readonly value: number | null;
  readonly evidence: HostMetricEvidence;
}

/** Compute bounded CPU% deltas across successive launchd `ps` metric samples. */
export function createLaunchdCpuSampler(config: {
  readonly nowMs: () => number;
  readonly maxSampleIntervalMs: number;
}) {
  const { nowMs, maxSampleIntervalMs } = config;
  const samples = new Map<
    string,
    {
      readonly pid: number;
      readonly startedAt: string | null;
      readonly cpuUsageNSec: bigint;
      readonly capturedAtMs: number;
    }
  >();

  function cpuPercent(input: {
    readonly sampleKey: string;
    readonly state: HostAppRow['state'];
    readonly pid: number | null;
    readonly startedAt: string | null;
    readonly cpuUsageNSec: number | null;
    readonly capturedAt: string;
  }): LaunchdCpuReading {
    const capturedAtMs = nowMs();
    if (
      (input.state !== 'running' && input.state !== 'degraded') ||
      input.pid === null ||
      input.cpuUsageNSec === null
    ) {
      samples.delete(input.sampleKey);
      return {
        value: null,
        evidence: evidence('unavailable', LAUNCHD_METRIC_SOURCE, input.capturedAt),
      };
    }

    const currentNSec = BigInt(input.cpuUsageNSec);
    const previous = samples.get(input.sampleKey);
    samples.set(input.sampleKey, {
      pid: input.pid,
      startedAt: input.startedAt,
      cpuUsageNSec: currentNSec,
      capturedAtMs,
    });

    if (
      previous === undefined ||
      previous.pid !== input.pid ||
      previous.startedAt !== input.startedAt ||
      currentNSec < previous.cpuUsageNSec
    ) {
      return {
        value: null,
        evidence: evidence(
          previous !== undefined ? 'reset' : 'warming',
          LAUNCHD_METRIC_SOURCE,
          input.capturedAt,
        ),
      };
    }

    const elapsedMs = capturedAtMs - previous.capturedAtMs;
    if (
      !Number.isFinite(elapsedMs) ||
      elapsedMs <= 0 ||
      elapsedMs > maxSampleIntervalMs
    ) {
      return {
        value: null,
        evidence: evidence(
          elapsedMs > maxSampleIntervalMs ? 'stale' : 'reset',
          LAUNCHD_METRIC_SOURCE,
          input.capturedAt,
        ),
      };
    }

    const elapsedNSec = BigInt(Math.round(elapsedMs * 1_000_000));
    if (elapsedNSec <= 0n) {
      return {
        value: null,
        evidence: evidence('reset', LAUNCHD_METRIC_SOURCE, input.capturedAt),
      };
    }
    const milliPercent = ((currentNSec - previous.cpuUsageNSec) * 100_000n) / elapsedNSec;
    if (milliPercent > BigInt(Number.MAX_SAFE_INTEGER)) {
      return {
        value: null,
        evidence: evidence('unavailable', LAUNCHD_METRIC_SOURCE, input.capturedAt),
      };
    }
    const windowMs = Math.min(maxSampleIntervalMs, Number(elapsedNSec) / 1_000_000);
    return {
      value: Number(milliPercent) / 1_000,
      evidence: evidence('measured', LAUNCHD_METRIC_SOURCE, input.capturedAt, windowMs),
    };
  }

  function retainOnly(observed: ReadonlySet<string>): void {
    for (const key of samples.keys()) {
      if (!observed.has(key)) samples.delete(key);
    }
  }

  return { cpuPercent, retainOnly };
}

function launchdObservationState(
  inspection: LaunchdAgentInspection,
  kind: DiscoveredLaunchdDevStandEntry['kind'],
): { readonly state: HostAppRow['state']; readonly incident: string | null } {
  if (!inspection.loaded) {
    return { state: 'stopped', incident: null };
  }
  if (inspection.state === 'running') {
    return { state: 'running', incident: null };
  }
  if (isLaunchdStartingState(inspection.state)) {
    return { state: 'starting', incident: null };
  }
  if (inspection.jobState === 'spawn failed') {
    return { state: 'failed', incident: 'spawn-failed' };
  }
  if (
    inspection.lastTerminatingSignal !== undefined &&
    inspection.lastTerminatingSignal !== null
  ) {
    return { state: 'failed', incident: 'signal' };
  }
  if (inspection.lastExitCode !== null && inspection.lastExitCode !== 0) {
    return { state: 'failed', incident: `exit-code-${inspection.lastExitCode}` };
  }
  if (kind === 'scheduled') {
    return { state: 'scheduled', incident: null };
  }
  if (kind === 'job' && inspection.lastExitCode === 0) {
    return { state: 'running', incident: null };
  }
  return { state: 'stopped', incident: null };
}

function normalizeNonNegativeSafeInteger(value: number | null): number | null {
  if (value === null || !Number.isFinite(value) || value < 0) return null;
  const rounded = Math.round(value);
  return Number.isSafeInteger(rounded) && rounded >= 0 ? rounded : null;
}

function normalizeNonNegativeMetric(value: number | null): number | null {
  if (value === null || !Number.isFinite(value) || value < 0) return null;
  return value;
}

/** Build an honest `observer-unknown` row when `launchctl print` fails for a managed agent. */
export function failedLaunchdRow(input: {
  readonly identity: HostAppIdentity;
  readonly entry: DiscoveredLaunchdDevStandEntry;
  readonly passport: DevStandProjectPassport | undefined;
  readonly capturedAt: string;
}): HostAppRow {
  const failed = evidence('observer-failed', LAUNCHD_METRIC_SOURCE, input.capturedAt);
  return {
    identity: input.identity,
    management: input.entry.management,
    selector: selector(input.identity),
    ...(input.passport?.repositoryId
      ? { repositoryId: input.passport.repositoryId }
      : {}),
    ...(input.passport?.presentation
      ? { presentation: input.passport.presentation.presentation }
      : {}),
    alias: input.entry.standId,
    process: input.entry.roleId,
    state: 'observer-unknown',
    incident: 'observation-failed',
    releaseSha: DEV_STAND_ZERO_RELEASE_SHA,
    activeReleaseSha: DEV_STAND_ZERO_RELEASE_SHA,
    binding: null,
    unit: input.entry.unit,
    pid: null,
    uptimeMs: null,
    restarts: null,
    nextRestartDelayMs: null,
    cpuUsageNSec: null,
    cpuUsageNSecExact: null,
    cpuPercent: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    metricEvidence: {
      cpuUsageNSec: failed,
      cpuPercent: failed,
      memoryCurrentBytes: failed,
      memoryPeakBytes: failed,
      memoryHighBytes: failed,
      memoryLimitBytes: failed,
      tasksCurrent: failed,
    },
    contract: 'operator-v1',
  };
}

/** Project one live macOS LaunchAgent inspection into a `HostAppRow` with honest metric evidence. */
export function observedLaunchdRow(input: {
  readonly identity: HostAppIdentity;
  readonly entry: DiscoveredLaunchdDevStandEntry;
  readonly passport: DevStandProjectPassport | undefined;
  readonly inspection: LaunchdAgentInspection;
  readonly cpu: ReturnType<typeof createLaunchdCpuSampler>;
  readonly nowDate: Date;
  readonly capturedAt: string;
}): HostAppRow {
  const rowSelector = selector(input.identity);
  const mapped = launchdObservationState(input.inspection, input.entry.kind);
  const pid =
    input.inspection.pid !== null && input.inspection.pid > 0
      ? input.inspection.pid
      : null;

  let computedUptimeMs: number | null = null;
  if (
    (mapped.state === 'running' || mapped.state === 'degraded') &&
    input.inspection.startedAt !== null
  ) {
    const startedMs = Date.parse(input.inspection.startedAt);
    if (Number.isFinite(startedMs)) {
      computedUptimeMs = Math.max(0, input.nowDate.getTime() - startedMs);
    }
  }

  const cpuUsageNSec = normalizeNonNegativeSafeInteger(input.inspection.cpuUsageNSec);
  const cpuUsageNSecExact = cpuUsageNSec !== null ? String(cpuUsageNSec) : null;
  const memoryCurrentBytes = normalizeNonNegativeMetric(
    input.inspection.memoryCurrentBytes,
  );
  const cpuReading = input.cpu.cpuPercent({
    sampleKey: `${rowSelector}\u0000${input.entry.unit}`,
    state: mapped.state,
    pid,
    startedAt: input.inspection.startedAt,
    cpuUsageNSec,
    capturedAt: input.capturedAt,
  });
  const unsupportedCgroup = evidence('unsupported', 'none', input.capturedAt);

  return {
    identity: input.identity,
    management: input.entry.management,
    selector: rowSelector,
    ...(input.passport?.repositoryId
      ? { repositoryId: input.passport.repositoryId }
      : {}),
    ...(input.passport?.presentation
      ? { presentation: input.passport.presentation.presentation }
      : {}),
    alias: input.entry.standId,
    process: input.entry.roleId,
    state: mapped.state,
    incident: mapped.incident,
    releaseSha: DEV_STAND_ZERO_RELEASE_SHA,
    activeReleaseSha: DEV_STAND_ZERO_RELEASE_SHA,
    binding: null,
    unit: input.entry.unit,
    pid,
    uptimeMs: computedUptimeMs,
    restarts: null,
    nextRestartDelayMs: null,
    cpuUsageNSec,
    cpuUsageNSecExact,
    cpuPercent: cpuReading.value,
    memoryCurrentBytes,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    metricEvidence: {
      cpuUsageNSec: valueEvidence(cpuUsageNSec, LAUNCHD_METRIC_SOURCE, input.capturedAt),
      cpuPercent: cpuReading.evidence,
      memoryCurrentBytes: valueEvidence(
        memoryCurrentBytes,
        LAUNCHD_METRIC_SOURCE,
        input.capturedAt,
      ),
      memoryPeakBytes: unsupportedCgroup,
      memoryHighBytes: unsupportedCgroup,
      memoryLimitBytes: unsupportedCgroup,
      tasksCurrent: unsupportedCgroup,
    },
    contract: 'operator-v1',
  };
}
