import {
  type LaunchctlRunner,
  resolveLaunchdUserDomain,
} from '../supervisor/launchd-managed-agent.ts';
import {
  inspectLaunchdAgent,
  type LaunchdAgentInspection,
  type LaunchdProcessMetrics,
} from '../supervisor/launchd-managed-inspect.ts';
import {
  type HostAppRow,
  type HostAppsSnapshot,
  HostAppsSnapshotSchema,
} from './contract.ts';
import type { HostAppsLogSlice } from './contract-events.ts';
import {
  type DevStandSnapshotError,
  devStandDeploymentOf,
  hostAppIdentityOfDevStandUnit,
  loadDevStandPassportsByRoot,
} from './dev-stand-discovery.ts';
import { createDevStandLogDecorator } from './dev-stand-logs.ts';
import {
  type DiscoveredLaunchdDevStandEntry,
  discoverManagedLaunchdDevStands,
} from './launchd-dev-stand-discovery.ts';
import {
  createLaunchdCpuSampler,
  failedLaunchdRow,
  observedLaunchdRow,
} from './launchd-dev-stand-rows.ts';
import type { HostAppsLogQueryOptions } from './log-query.ts';
import type { HostAppsPresentations } from './presentation.ts';
import type { HostAppsReadOptions } from './read-options.ts';
import { deploymentKey, selector } from './row-projection.ts';

const CPU_MAX_SAMPLE_INTERVAL_MS = 10_000;
const DEFAULT_DARWIN_UID = 501;

async function observeLaunchdEntries(input: {
  readonly entries: readonly DiscoveredLaunchdDevStandEntry[];
  readonly domain?: string;
  readonly uid: number;
  readonly runLaunchctl?: LaunchctlRunner;
  readonly readProcessMetrics?: (pid: number) => Promise<LaunchdProcessMetrics>;
  readonly options: HostAppsReadOptions;
}): Promise<Map<string, LaunchdAgentInspection | null>> {
  const results = new Map<string, LaunchdAgentInspection | null>();
  if (input.entries.length === 0) return results;

  let resolvedDomain: string;
  try {
    resolvedDomain =
      input.domain ?? (await resolveLaunchdUserDomain(input.uid, input.runLaunchctl));
  } catch {
    // tolerates: launchctl domain probe failure marks every managed agent as observer-unknown unless aborted.
    input.options.signal?.throwIfAborted();
    for (const entry of input.entries) results.set(entry.unit, null);
    return results;
  }

  const inspections = await Promise.all(
    input.entries.map(async (entry): Promise<[string, LaunchdAgentInspection | null]> => {
      input.options.signal?.throwIfAborted();
      try {
        const inspection = await inspectLaunchdAgent({
          domain: resolvedDomain,
          label: entry.label,
          ...(input.runLaunchctl !== undefined
            ? { runLaunchctl: input.runLaunchctl }
            : {}),
          ...(input.readProcessMetrics !== undefined
            ? { readProcessMetrics: input.readProcessMetrics }
            : {}),
        });
        return [entry.unit, inspection];
      } catch {
        // tolerates: a single launchd inspection failure degrades that row to observer-unknown unless aborted.
        input.options.signal?.throwIfAborted();
        return [entry.unit, null];
      }
    }),
  );
  for (const [unit, inspection] of inspections) {
    results.set(unit, inspection);
  }
  return results;
}

/**
 * Decorate a host-apps operator on macOS so managed LaunchAgents owned by `devkit dev`
 * (`dev-stand`) and `devkit process` (`quick-run`) appear in read-only `snapshot()` and
 * `presentations()` alongside catalog deployments without altering `revisionSha256`.
 */
export function withLaunchdDevStandsObservation<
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
    readonly launchdAgentsDir: string | null;
    readonly catalogFile?: string;
    readonly stateRoot?: string;
    readonly domain?: string;
    readonly uid?: number;
    readonly runLaunchctl?: LaunchctlRunner;
    readonly readProcessMetrics?: (pid: number) => Promise<LaunchdProcessMetrics>;
    readonly now?: () => Date;
    readonly cpuNowMs?: () => number;
  },
): Operator {
  const now = input.now ?? (() => new Date());
  const uid = input.uid ?? process.getuid?.() ?? DEFAULT_DARWIN_UID;
  const cpu = createLaunchdCpuSampler({
    nowMs: input.cpuNowMs ?? (() => performance.now()),
    maxSampleIntervalMs: CPU_MAX_SAMPLE_INTERVAL_MS,
  });

  const snapshot = async (
    options: HostAppsReadOptions = {},
  ): Promise<HostAppsSnapshot> => {
    options.signal?.throwIfAborted();
    const [baseSnapshot, discovered] = await Promise.all([
      operator.snapshot(options),
      discoverManagedLaunchdDevStands({ launchdAgentsDir: input.launchdAgentsDir }),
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

    const [passports, inspections] = await Promise.all([
      loadDevStandPassportsByRoot(candidates),
      observeLaunchdEntries({
        entries: candidates,
        ...(input.domain !== undefined ? { domain: input.domain } : {}),
        uid,
        ...(input.runLaunchctl !== undefined ? { runLaunchctl: input.runLaunchctl } : {}),
        ...(input.readProcessMetrics !== undefined
          ? { readProcessMetrics: input.readProcessMetrics }
          : {}),
        options,
      }),
    ]);
    options.signal?.throwIfAborted();

    const nowDate = now();
    const capturedAt = nowDate.toISOString();
    const usedSelectors = new Set(baseSnapshot.rows.map((row) => row.selector));
    const devStandRows: HostAppRow[] = [];

    for (const entry of candidates) {
      const passport = passports.get(entry.projectRoot);
      const identity = hostAppIdentityOfDevStandUnit(entry, passport, usedSelectors);
      const inspection = inspections.get(entry.unit) ?? null;
      if (inspection === null) {
        devStandErrors.push({
          deployment: deploymentKey(identity),
          outcome: 'observation-failed',
        });
        devStandRows.push(failedLaunchdRow({ identity, entry, passport, capturedAt }));
        continue;
      }
      observedCpuSampleKeys.add(`${selector(identity)}\u0000${entry.unit}`);
      devStandRows.push(
        observedLaunchdRow({
          identity,
          entry,
          passport,
          inspection,
          cpu,
          nowDate,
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
            await discoverManagedLaunchdDevStands({
              launchdAgentsDir: input.launchdAgentsDir,
            })
          ).entries.map((entry) => ({
            entry,
            source: { kind: 'file', logPath: entry.logPath },
          })),
        ...(input.catalogFile !== undefined ? { catalogFile: input.catalogFile } : {}),
        ...(input.stateRoot !== undefined ? { stateRoot: input.stateRoot } : {}),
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
    const discovered = await discoverManagedLaunchdDevStands({
      launchdAgentsDir: input.launchdAgentsDir,
    });
    if (discovered.entries.length === 0) return merged;
    const passports = await loadDevStandPassportsByRoot(discovered.entries);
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
