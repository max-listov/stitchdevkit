import {
  systemdUnitAwaitsRestart,
  systemdUnitCrashLoops,
} from '../supervisor/systemd-unit-lifecycle.ts';
import { readHostUptimeSeconds } from '../system/boot-clock.ts';
import {
  type HostAppIdentity,
  type HostAppRow,
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from './contract.ts';
import {
  DEV_STAND_ZERO_RELEASE_SHA,
  type DevStandProjectPassport,
  type DevStandSnapshotError,
  type DiscoveredDevStandUnit,
  devStandDeploymentOf,
  discoverManagedSystemdDevStands,
  hostAppIdentityOfDevStandUnit,
  loadDevStandPassportsByRoot,
} from './dev-stand-discovery.ts';
import type { HostAppsDriver, HostAppsSystemdObservation } from './driver-contract.ts';
import type { HostAppsPresentations } from './presentation.ts';
import type { HostAppProcessInstance } from './process-instance.ts';
import type { HostAppsReadOptions } from './read-options.ts';
import {
  createHostAppsCpuSampler,
  deploymentKey,
  evidence,
  incidentOf,
  selector,
  uptimeMs,
} from './row-projection.ts';
import { scheduledDevStandRow } from './scheduled-row.ts';
import { cgroupFields } from './snapshot-rows.ts';
import { createDefaultHostAppsDriver } from './systemd-driver.ts';

const CPU_MAX_SAMPLE_INTERVAL_MS = 10_000;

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

function failedDevStandRow(input: {
  identity: HostAppIdentity;
  entry: DiscoveredDevStandUnit;
  passport: DevStandProjectPassport | undefined;
  incident: string;
  capturedAt: string;
}): HostAppRow {
  const unavailable = evidence('observer-failed', 'systemd-cgroup', input.capturedAt);
  return {
    identity: input.identity,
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

async function observeDevStandUnits(
  driver: HostAppsDriver,
  units: readonly string[],
  options: HostAppsReadOptions,
): Promise<Map<string, HostAppsSystemdObservation | null>> {
  const results = new Map<string, HostAppsSystemdObservation | null>();
  if (units.length === 0) return results;

  if (driver.observeMany) {
    try {
      const batch = await driver.observeMany(units, options);
      for (const unit of units) {
        results.set(unit, batch.get(unit) ?? null);
      }
      return results;
    } catch {
      // tolerates: batch systemctl show failure falls back to per-unit observation unless aborted.
      options.signal?.throwIfAborted();
      if (units.length === 1) {
        const single = units[0];
        if (single !== undefined) results.set(single, null);
        return results;
      }
    }
  }

  for (const unit of units) {
    options.signal?.throwIfAborted();
    try {
      results.set(unit, await driver.observe(unit, options));
    } catch {
      // tolerates: a single unit observation failure surfaces as an observer-unknown row and degraded snapshot error.
      options.signal?.throwIfAborted();
      results.set(unit, null);
    }
  }
  return results;
}

async function observedDevStandRow(input: {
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

/**
 * Decorate a host-apps operator so managed `systemd` DEV stands (`dev-stands.json` and units
 * carrying `[X-StitchDevKit-DevStand]`) appear in read-only `snapshot()` and `presentations()`
 * alongside catalog deployments without altering `revisionSha256` or `catalogRevision`.
 */
export function withSystemdDevStandsObservation<
  Operator extends {
    snapshot(options?: HostAppsReadOptions): Promise<HostAppsSnapshot>;
    presentations?: () => Promise<HostAppsPresentations>;
  },
>(
  operator: Operator,
  input: {
    profileFile: string;
    systemdUnitDir: string | null;
    driver?: HostAppsDriver;
    now?: () => Date;
    cpuNowMs?: () => number;
    readUptimeSeconds?: () => Promise<number>;
  },
): Operator {
  const driver = input.driver ?? createDefaultHostAppsDriver();
  const now = input.now ?? (() => new Date());
  const readUptime = input.readUptimeSeconds ?? readHostUptimeSeconds;
  const cpu = createHostAppsCpuSampler({
    nowMs: input.cpuNowMs ?? (() => performance.now()),
    maxSampleIntervalMs: CPU_MAX_SAMPLE_INTERVAL_MS,
  });

  const snapshot = async (
    options: HostAppsReadOptions = {},
  ): Promise<HostAppsSnapshot> => {
    options.signal?.throwIfAborted();
    const [baseSnapshot, discovered] = await Promise.all([
      operator.snapshot(options),
      discoverManagedSystemdDevStands({
        profileFile: input.profileFile,
        systemdUnitDir: input.systemdUnitDir,
      }),
    ]);
    options.signal?.throwIfAborted();

    const baseUnits = new Set(
      baseSnapshot.rows
        .map((row) => row.unit)
        .filter((unit): unit is string => unit !== null),
    );
    const candidates = discovered.entries.filter((entry) => !baseUnits.has(entry.unit));
    const observedCpuSampleKeys = new Set<string>();
    const devStandErrors: DevStandSnapshotError[] = [...discovered.errors];

    if (candidates.length === 0) {
      cpu.retainOnly(observedCpuSampleKeys);
      if (devStandErrors.length === 0) return baseSnapshot;
      return HostAppsSnapshotSchema.parse({
        ...baseSnapshot,
        outcome: 'degraded',
        errors: [...baseSnapshot.errors, ...devStandErrors],
      });
    }

    const validUnits = candidates
      .filter((entry) => entry.validUnit)
      .map((entry) => entry.unit);
    const [passports, observedUnits] = await Promise.all([
      loadDevStandPassportsByRoot(candidates),
      observeDevStandUnits(driver, validUnits, options),
    ]);
    options.signal?.throwIfAborted();

    let uptimePromise: Promise<number> | undefined;
    const readUptimeOnce = () => {
      if (uptimePromise === undefined) uptimePromise = readUptime();
      return uptimePromise;
    };

    const capturedAt = now().toISOString();
    const usedSelectors = new Set(baseSnapshot.rows.map((row) => row.selector));
    const devStandRows: HostAppRow[] = [];

    for (const entry of candidates) {
      const passport = passports.get(entry.projectRoot);
      const identity = hostAppIdentityOfDevStandUnit(entry, passport, usedSelectors);
      if (!entry.validUnit) {
        devStandErrors.push({
          deployment: deploymentKey(identity),
          outcome: 'observation-failed',
        });
        devStandRows.push(
          failedDevStandRow({
            identity,
            entry,
            passport,
            incident: 'invalid-unit-name',
            capturedAt,
          }),
        );
        continue;
      }

      const observation = observedUnits.get(entry.unit) ?? null;
      if (observation === null) {
        devStandErrors.push({
          deployment: deploymentKey(identity),
          outcome: 'observation-failed',
        });
        devStandRows.push(
          failedDevStandRow({
            identity,
            entry,
            passport,
            incident: 'observation-failed',
            capturedAt,
          }),
        );
        continue;
      }

      observedCpuSampleKeys.add(`${selector(identity)}\u0000${entry.unit}`);
      const row = await observedDevStandRow({
        identity,
        entry,
        passport,
        observation,
        cpu,
        readUptimeOnce,
        capturedAt,
      });
      if (entry.timer === null) {
        devStandRows.push(row);
        continue;
      }
      const timer = entry.timer;
      const scheduled = await scheduledDevStandRow({
        row,
        timer,
        driver,
        observation,
        options,
        readUptimeOnce,
        capturedAt,
      }).catch((error: unknown) => {
        // tolerates: a timer that cannot be read leaves the role observer-unknown and the snapshot degraded.
        options.signal?.throwIfAborted();
        if (error instanceof Error) return null;
        throw error;
      });
      if (scheduled !== null) {
        devStandRows.push(scheduled);
        continue;
      }
      devStandErrors.push({
        deployment: deploymentKey(identity),
        outcome: 'observation-failed',
      });
      devStandRows.push(
        failedDevStandRow({
          identity,
          entry,
          passport,
          incident: 'observation-failed',
          capturedAt,
        }),
      );
    }

    cpu.retainOnly(observedCpuSampleKeys);
    const mergedRows = [...baseSnapshot.rows, ...devStandRows].sort((left, right) =>
      left.selector.localeCompare(right.selector),
    );
    const mergedErrors = [...baseSnapshot.errors, ...devStandErrors];

    return HostAppsSnapshotSchema.parse({
      ...baseSnapshot,
      outcome:
        baseSnapshot.outcome === 'degraded' || mergedErrors.length > 0
          ? 'degraded'
          : 'ok',
      rows: mergedRows,
      errors: mergedErrors,
    });
  };

  if (operator.presentations === undefined) {
    return { ...operator, snapshot };
  }

  const basePresentations = operator.presentations;
  const presentations = async (): Promise<HostAppsPresentations> => {
    const merged = new Map(await basePresentations());
    const discovered = await discoverManagedSystemdDevStands({
      profileFile: input.profileFile,
      systemdUnitDir: input.systemdUnitDir,
    });
    if (discovered.entries.length === 0) return merged;
    const passports = await loadDevStandPassportsByRoot(discovered.entries);
    /* A presentation belongs to a deployment, which a role's collision never renames. */
    for (const entry of discovered.entries) {
      const passport = passports.get(entry.projectRoot);
      if (!passport?.presentation) continue;
      const key = deploymentKey(devStandDeploymentOf(entry, passport));
      if (!merged.has(key)) merged.set(key, passport.presentation);
    }
    return merged;
  };

  return { ...operator, snapshot, presentations };
}
