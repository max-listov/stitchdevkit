import {
  systemdUnitAwaitsRestart,
  systemdUnitCrashLoops,
} from '../supervisor/systemd-unit-lifecycle.ts';
import type { HostAppIdentity, HostAppRow } from './contract.ts';
import {
  DEV_STAND_ZERO_RELEASE_SHA,
  type DevStandProjectPassport,
} from './dev-stand-discovery.ts';
import type { DiscoveredDevStandUnit } from './discovered-unit.ts';
import type { HostAppsSystemdObservation } from './driver-contract.ts';
import type { HostAppProcessInstance } from './process-instance.ts';
import {
  type createHostAppsCpuSampler,
  evidence,
  incidentOf,
  selector,
  uptimeMs,
} from './row-projection.ts';
import { cgroupFields } from './snapshot-rows.ts';

export function devStandObservationState(observation: HostAppsSystemdObservation): {
  state: HostAppRow['state'];
  incident: string | null;
  restarts: number | null;
} {
  if (observation.loadState === 'not-found') {
    return { state: 'missing', incident: 'unit-not-found', restarts: null };
  }
  if (observation.loadState === 'masked') {
    return { state: 'missing', incident: 'unit-masked', restarts: null };
  }
  if (observation.loadState === 'error' || observation.loadState === 'bad-setting') {
    return {
      state: 'failed',
      incident: 'unit-load-error',
      restarts: observation.restarts,
    };
  }
  if (systemdUnitAwaitsRestart(observation)) {
    return {
      state: systemdUnitCrashLoops(observation) ? 'crash-looping' : 'failed',
      incident: incidentOf(observation, undefined),
      restarts: observation.restarts,
    };
  }
  if (
    observation.activeState === 'activating' ||
    observation.activeState === 'reloading'
  ) {
    return { state: 'starting', incident: null, restarts: observation.restarts };
  }
  if (observation.activeState === 'failed') {
    return {
      state: 'failed',
      incident:
        observation.result !== '' && observation.result !== 'success'
          ? observation.result
          : 'failed',
      restarts: observation.restarts,
    };
  }
  if (
    observation.activeState === 'active' &&
    (observation.subState === 'running' || observation.subState === 'exited')
  ) {
    const healthy = observation.result === 'success' || observation.result === '';
    return {
      state: healthy ? 'running' : 'degraded',
      incident: healthy ? null : observation.result,
      restarts: observation.restarts,
    };
  }
  if (
    observation.activeState === 'inactive' ||
    observation.activeState === 'deactivating'
  ) {
    return {
      state: 'stopped',
      incident:
        observation.activeState === 'deactivating' ? 'systemd-deactivating' : null,
      restarts: observation.restarts,
    };
  }
  return {
    state: 'observer-unknown',
    incident: 'systemd-state-unknown',
    restarts: observation.restarts,
  };
}

export function failedDevStandRow(input: {
  identity: HostAppIdentity;
  entry: DiscoveredDevStandUnit;
  passport: DevStandProjectPassport | undefined;
  incident: string;
  capturedAt: string;
}): HostAppRow {
  const unavailable = evidence('observer-failed', 'systemd-cgroup', input.capturedAt);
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
    incident: input.incident,
    releaseSha: DEV_STAND_ZERO_RELEASE_SHA,
    activeReleaseSha: DEV_STAND_ZERO_RELEASE_SHA,
    binding: null,
    unit: input.entry.unit,
    pid: null,
    uptimeMs: null,
    restarts: null,
    cpuUsageNSec: null,
    cpuUsageNSecExact: null,
    cpuPercent: null,
    memoryCurrentBytes: null,
    memoryPeakBytes: null,
    memoryHighBytes: null,
    memoryLimitBytes: null,
    tasksCurrent: null,
    metricEvidence: {
      cpuUsageNSec: unavailable,
      cpuPercent: unavailable,
      memoryCurrentBytes: unavailable,
      memoryPeakBytes: unavailable,
      memoryHighBytes: unavailable,
      memoryLimitBytes: unavailable,
      tasksCurrent: unavailable,
    },
    contract: 'operator-v1',
  };
}

export async function observedDevStandRow(input: {
  identity: HostAppIdentity;
  entry: DiscoveredDevStandUnit;
  passport: DevStandProjectPassport | undefined;
  observation: HostAppsSystemdObservation;
  cpu: ReturnType<typeof createHostAppsCpuSampler>;
  readUptimeOnce: () => Promise<number>;
  capturedAt: string;
}): Promise<HostAppRow> {
  const rowSelector = selector(input.identity);
  const mapped = devStandObservationState(input.observation);
  const pid =
    input.observation.pid !== null && input.observation.pid > 0
      ? input.observation.pid
      : null;
  const normalizedObservation: HostAppsSystemdObservation = {
    ...input.observation,
    pid,
  };
  const cpuSampleKey = `${rowSelector}\u0000${input.entry.unit}`;
  const cpuReading = input.cpu.cpuPercent(
    cpuSampleKey,
    normalizedObservation,
    input.capturedAt,
  );
  const shouldMeasureUptime =
    (mapped.state === 'running' || mapped.state === 'degraded') &&
    input.observation.activeEnterTimestampMonotonic !== null &&
    input.observation.activeEnterTimestampMonotonic > 0;
  const computedUptimeMs = shouldMeasureUptime
    ? await uptimeMs(
        input.observation.activeEnterTimestampMonotonic,
        input.readUptimeOnce,
      )
    : null;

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
    ...(input.observation.invocationId
      ? {
          instance: {
            kind: 'systemd',
            invocationId: input.observation.invocationId,
            pid,
          } satisfies HostAppProcessInstance,
        }
      : {}),
    uptimeMs: computedUptimeMs,
    restarts: mapped.restarts,
    nextRestartDelayMs: input.observation.nextRestartDelayMs ?? null,
    ...cgroupFields({
      observation: normalizedObservation,
      cpu: cpuReading,
      capturedAt: input.capturedAt,
    }),
    contract: 'operator-v1',
  };
}
