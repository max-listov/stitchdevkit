import { readHostUptimeSeconds } from '../system/boot-clock.ts';
import {
  type HostAppRow,
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from './contract.ts';
import type { HostAppsLogSlice } from './contract-events.ts';
import {
  type DevStandSnapshotError,
  devStandDeploymentOf,
  discoverManagedSystemdDevStands,
  hostAppIdentityOfDevStandUnit,
  loadDevStandPassportsByRoot,
} from './dev-stand-discovery.ts';
import { createDevStandLogDecorator } from './dev-stand-logs.ts';
import { failedDevStandRow, observedDevStandRow } from './dev-stand-rows.ts';
import type { HostAppsDriver, HostAppsSystemdObservation } from './driver-contract.ts';
import type { HostAppsLogQueryOptions } from './log-query.ts';
import type { HostAppsPresentations } from './presentation.ts';
import type { HostAppsReadOptions } from './read-options.ts';
import { createHostAppsCpuSampler, deploymentKey, selector } from './row-projection.ts';
import { scheduledDevStandRow } from './scheduled-row.ts';
import { createDefaultHostAppsDriver } from './systemd-driver.ts';

const CPU_MAX_SAMPLE_INTERVAL_MS = 10_000;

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

/**
 * Decorate a host-apps operator so managed `systemd` DEV stands (`dev-stands.json` and units
 * carrying `[X-StitchDevKit-DevStand]` or `[X-StitchDevKit-QuickRun]`) appear in read-only
 * `snapshot()`, `presentations()`, and `logSlice()` alongside catalog deployments without
 * altering `revisionSha256` or `catalogRevision`.
 */
export function withSystemdDevStandsObservation<
  Operator extends {
    snapshot(options?: HostAppsReadOptions): Promise<HostAppsSnapshot>;
    presentations?: () => Promise<HostAppsPresentations>;
    logSlice?: (
      target: string,
      lines?: number,
      cursor?: string,
      options?: HostAppsLogQueryOptions,
    ) => Promise<HostAppsLogSlice>;
    logs?: (
      target: string,
      lines?: number,
      options?: HostAppsLogQueryOptions,
    ) => Promise<string[]>;
  },
>(
  operator: Operator,
  input: {
    profileFile: string;
    systemdUnitDir: string | null;
    catalogFile?: string;
    stateRoot?: string;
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

  const decoratedLogs = operator.logSlice
    ? createDevStandLogDecorator({
        baseLogSlice: operator.logSlice,
        discoverTargets: async () =>
          (
            await discoverManagedSystemdDevStands({
              profileFile: input.profileFile,
              systemdUnitDir: input.systemdUnitDir,
            })
          ).entries.map((entry) => ({
            entry,
            source: { kind: 'journal', unit: entry.unit },
          })),
        ...(input.catalogFile !== undefined ? { catalogFile: input.catalogFile } : {}),
        ...(input.stateRoot !== undefined ? { stateRoot: input.stateRoot } : {}),
        driver,
        now,
      })
    : undefined;
  const logOverlay =
    decoratedLogs === undefined
      ? {}
      : {
          logSlice: decoratedLogs.logSlice,
          ...(operator.logs !== undefined ? { logs: decoratedLogs.logs } : {}),
        };

  if (operator.presentations === undefined) {
    return { ...operator, snapshot, ...logOverlay };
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

  return { ...operator, snapshot, presentations, ...logOverlay };
}
