import os from 'node:os';
import {
  hostAppIdentityOfDevStandUnit,
  loadDevStandPassportsByRoot,
} from '../host-apps/dev-stand-discovery.ts';
import {
  type DiscoveredLaunchdDevStandEntry,
  discoverManagedLaunchdDevStands,
} from '../host-apps/launchd-dev-stand-discovery.ts';
import {
  createLaunchdCpuSampler,
  failedLaunchdRow,
  observedLaunchdRow,
} from '../host-apps/launchd-dev-stand-rows.ts';
import { parseLogSinceInstant } from '../host-apps/log-query.ts';
import { selector as hostAppSelector } from '../host-apps/row-projection.ts';
import {
  type LaunchctlRunner,
  resolveLaunchdUserDomain,
} from '../supervisor/launchd-managed-agent.ts';
import {
  inspectLaunchdAgent,
  type LaunchdAgentInspection,
  type LaunchdProcessMetrics,
} from '../supervisor/launchd-managed-inspect.ts';
import { defaultDarwinLaunchdPaths } from '../supervisor/launchd-managed-plist.ts';
import {
  DEFAULT_TARGET_LOG_BYTES,
  MAX_TARGET_LOG_BYTES,
  MAX_TARGET_LOG_LINES,
} from './logs/contract.ts';
import { readFileTargetLogPage } from './logs/target-log-resolve.ts';
import {
  filterNodeAppSummaries,
  type NodeAppSummary,
  type NodeAppsFilter,
  type NodeAppsReadResult,
  type NodeTargetLogsClientInput,
  type NodeTargetLogsReadResult,
  normalizeTargetLogSelector,
  projectTargetLogPage,
} from './read/apps-logs-facade.ts';
import { mapHostAppCondition } from './snapshot/providers-core.ts';

const DEFAULT_DARWIN_UID = 501;

export interface LocalLaunchdReadOptions {
  readonly launchdAgentsDir?: string;
  readonly launchdHomeDir?: string;
  readonly launchdDomain?: string;
  readonly launchdUid?: number;
  readonly runLaunchctl?: LaunchctlRunner;
  readonly readProcessMetrics?: (pid: number) => Promise<LaunchdProcessMetrics>;
  readonly now?: () => Date;
  readonly signal?: AbortSignal;
}

function resolveAgentsDir(options: LocalLaunchdReadOptions): string {
  if (options.launchdAgentsDir !== undefined) return options.launchdAgentsDir;
  return defaultDarwinLaunchdPaths(
    options.launchdHomeDir !== undefined ? { homeDir: options.launchdHomeDir } : {},
  ).agentsDir;
}

function matchesLaunchdTarget(
  selectorInput: ReturnType<typeof normalizeTargetLogSelector>,
  entry: DiscoveredLaunchdDevStandEntry,
  identity: {
    readonly projectId: string;
    readonly deploymentId: string;
    readonly environment: string;
    readonly targetId: string;
  },
  canonicalSelector: string,
): boolean {
  if (selectorInput === null) return false;
  const target = selectorInput.selector;
  if ('unit' in target) return entry.unit === target.unit || entry.label === target.unit;
  if ('selector' in target) {
    const raw = target.selector;
    return (
      canonicalSelector === raw ||
      entry.unit === raw ||
      entry.label === raw ||
      entry.standId === raw ||
      `${entry.standId}/${entry.roleId}` === raw
    );
  }
  if (
    identity.projectId === target.deployment.projectId &&
    identity.deploymentId === target.deployment.deploymentId &&
    identity.environment === target.deployment.environment &&
    identity.targetId === target.role
  ) {
    return true;
  }
  return (
    entry.standId === target.deployment.deploymentId &&
    entry.roleId === target.role &&
    (target.deployment.environment === 'development' ||
      target.deployment.environment === 'quick-run')
  );
}

/** Read managed macOS LaunchAgents directly into the canonical `NodeAppsReadResult` contract. */
export async function readLocalLaunchdNodeApps(
  filter: NodeAppsFilter = {},
  options: LocalLaunchdReadOptions = {},
): Promise<NodeAppsReadResult> {
  if (options.signal?.aborted) {
    return {
      status: 'unavailable',
      transport: 'local-launchd',
      reason: 'cancelled',
      detail: 'request aborted before launchd observation started',
    };
  }
  const now = options.now ?? (() => new Date());
  const agentsDir = resolveAgentsDir(options);
  const discovered = await discoverManagedLaunchdDevStands({
    launchdAgentsDir: agentsDir,
  });
  if (discovered.errors.length > 0) {
    return {
      status: 'unavailable',
      transport: 'local-launchd',
      reason: 'observer-failed',
      detail: `unable to read LaunchAgents directory ${agentsDir}`,
    };
  }
  const nowDate = now();
  const capturedAt = nowDate.toISOString();
  if (discovered.entries.length === 0) {
    return {
      status: 'ok',
      transport: 'local-launchd',
      nodeId: os.hostname(),
      capturedAt,
      apps: [],
    };
  }

  let domain: string;
  try {
    const uid = options.launchdUid ?? process.getuid?.() ?? DEFAULT_DARWIN_UID;
    domain =
      options.launchdDomain ??
      (await resolveLaunchdUserDomain(uid, options.runLaunchctl));
  } catch (error) {
    return {
      status: 'unavailable',
      transport: 'local-launchd',
      reason: 'observer-failed',
      detail: error instanceof Error ? error.message : String(error),
    };
  }

  const [passports, inspectedPairs] = await Promise.all([
    loadDevStandPassportsByRoot(discovered.entries),
    Promise.all(
      discovered.entries.map(
        async (entry): Promise<[string, LaunchdAgentInspection | null]> => {
          try {
            const inspection = await inspectLaunchdAgent({
              domain,
              label: entry.label,
              ...(options.runLaunchctl !== undefined
                ? { runLaunchctl: options.runLaunchctl }
                : {}),
              ...(options.readProcessMetrics !== undefined
                ? { readProcessMetrics: options.readProcessMetrics }
                : {}),
            });
            return [entry.unit, inspection];
          } catch {
            // tolerates: a single LaunchAgent inspection failure marks that row observer-unknown.
            return [entry.unit, null];
          }
        },
      ),
    ),
  ]);
  if (options.signal?.aborted) {
    return {
      status: 'unavailable',
      transport: 'local-launchd',
      reason: 'cancelled',
      detail: 'request aborted during launchd observation',
    };
  }

  const inspectionByUnit = new Map(inspectedPairs);
  const usedSelectors = new Set<string>();
  const cpu = createLaunchdCpuSampler({
    nowMs: () => nowDate.getTime(),
    maxSampleIntervalMs: 10_000,
  });
  const apps: NodeAppSummary[] = [];

  for (const entry of discovered.entries) {
    const passport = passports.get(entry.projectRoot);
    const identity = hostAppIdentityOfDevStandUnit(entry, passport, usedSelectors);
    const inspection = inspectionByUnit.get(entry.unit) ?? null;
    const row =
      inspection === null
        ? failedLaunchdRow({ identity, entry, passport, capturedAt })
        : observedLaunchdRow({
            identity,
            entry,
            passport,
            inspection,
            cpu,
            nowDate,
            capturedAt,
          });
    const activeEnteredAt =
      inspection?.startedAt ??
      (row.uptimeMs !== null
        ? new Date(nowDate.getTime() - row.uptimeMs).toISOString()
        : null);
    apps.push({
      selector: row.selector,
      projectId: row.identity.projectId,
      deploymentId: row.identity.deploymentId,
      environment: row.identity.environment,
      role: row.identity.targetId,
      alias: row.alias,
      unit: row.unit ?? entry.label,
      source: row.identity.environment === 'quick-run' ? 'quick-run' : 'dev-stand',
      state: row.state,
      condition: mapHostAppCondition(row.state),
      incident: row.incident,
      pid: row.pid,
      restarts: row.restarts,
      uptimeMs: row.uptimeMs,
      activeEnteredAt,
      memoryCurrentBytes: row.memoryCurrentBytes,
      memoryPeakBytes: row.memoryPeakBytes,
      memoryLimitBytes: row.memoryLimitBytes,
      cpuUsageNSec: row.cpuUsageNSecExact,
      tasksCurrent: row.tasksCurrent,
      productRelease: null,
      releaseSha: null,
      repositoryId: row.repositoryId ?? null,
      ports: [],
      routes: [],
    });
  }

  apps.sort((left, right) => left.selector.localeCompare(right.selector));
  return {
    status: 'ok',
    transport: 'local-launchd',
    nodeId: os.hostname(),
    capturedAt,
    apps: filterNodeAppSummaries(apps, filter),
  };
}

/** Read logs from a managed macOS LaunchAgent file into `NodeTargetLogsReadResult`. */
export async function readLocalLaunchdTargetLogs(
  input: NodeTargetLogsClientInput,
  options: LocalLaunchdReadOptions = {},
): Promise<NodeTargetLogsReadResult> {
  const signal = input.signal ?? options.signal;
  if (signal?.aborted) {
    return {
      status: 'unavailable',
      transport: 'local-launchd',
      reason: 'cancelled',
      detail: 'request aborted before launchd log read started',
    };
  }
  const normalized = normalizeTargetLogSelector(input.target);
  if (normalized === null) {
    return {
      status: 'unavailable',
      transport: 'local-launchd',
      reason: 'invalid-query',
      detail: 'target must be a non-empty selector (at most 384 characters)',
    };
  }
  const now = options.now ?? (() => new Date());
  const rawSince =
    input.since ??
    (input.from !== undefined && input.from !== 'tail' && input.from !== 'head'
      ? input.from
      : undefined);
  const sinceInstant =
    rawSince !== undefined ? parseLogSinceInstant(rawSince, now()) : null;
  if (rawSince !== undefined && sinceInstant === null) {
    return {
      status: 'unavailable',
      transport: 'local-launchd',
      reason: 'invalid-query',
      detail: `invalid since window "${rawSince}": expected ISO-8601 instant with timezone or compact duration (e.g. 15m, 1h)`,
    };
  }
  if (input.cursor !== undefined && input.from !== undefined) {
    return {
      status: 'unavailable',
      transport: 'local-launchd',
      reason: 'invalid-query',
      detail: 'cursor and from cannot be combined',
    };
  }

  const agentsDir = resolveAgentsDir(options);
  const discovered = await discoverManagedLaunchdDevStands({
    launchdAgentsDir: agentsDir,
  });
  if (discovered.errors.length > 0) {
    return {
      status: 'unavailable',
      transport: 'local-launchd',
      reason: 'observer-failed',
      detail: `unable to read LaunchAgents directory ${agentsDir}`,
    };
  }

  const passports = await loadDevStandPassportsByRoot(discovered.entries);
  const usedSelectors = new Set<string>();
  const matches: Array<{
    readonly entry: DiscoveredLaunchdDevStandEntry;
    readonly canonical: string;
  }> = [];
  for (const entry of discovered.entries) {
    const passport = passports.get(entry.projectRoot);
    const identity = hostAppIdentityOfDevStandUnit(entry, passport, usedSelectors);
    const canonical = hostAppSelector(identity);
    if (matchesLaunchdTarget(normalized, entry, identity, canonical)) {
      matches.push({ entry, canonical });
    }
  }

  if (matches.length === 0) {
    return {
      status: 'not-found',
      transport: 'local-launchd',
      target: normalized.displayTarget,
      detail: `target "${normalized.displayTarget}" was not found among managed LaunchAgents in ${agentsDir}`,
    };
  }
  if (matches.length > 1) {
    return {
      status: 'ambiguous',
      transport: 'local-launchd',
      target: normalized.displayTarget,
      detail: `target "${normalized.displayTarget}" matched ${matches.length} LaunchAgents (${matches.map((item) => item.canonical).join(', ')})`,
    };
  }
  const chosen = matches[0];
  if (!chosen) {
    return {
      status: 'not-found',
      transport: 'local-launchd',
      target: normalized.displayTarget,
      detail: `target "${normalized.displayTarget}" was not found`,
    };
  }

  const limit = Math.min(
    Math.max(1, Math.trunc(input.lines ?? 100)),
    MAX_TARGET_LOG_LINES,
  );
  const maxBytes = Math.min(
    Math.max(1, Math.trunc(input.maxBytes ?? DEFAULT_TARGET_LOG_BYTES)),
    MAX_TARGET_LOG_BYTES,
  );
  const page = await readFileTargetLogPage({
    binding: { unit: chosen.entry.label, namespace: null },
    logPath: chosen.entry.logPath,
    ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
    ...(input.direction !== undefined ? { direction: input.direction } : {}),
    from: input.from === 'head' ? 'head' : 'tail',
    ...(sinceInstant !== null ? { sinceMs: sinceInstant.getTime() } : {}),
    ...(input.match !== undefined && input.match.length > 0
      ? { match: input.match }
      : {}),
    limit,
    maxBytes,
    ...(signal !== undefined ? { signal } : {}),
  });
  return projectTargetLogPage({
    page,
    displayTarget: chosen.canonical,
    transport: 'local-launchd',
  });
}
