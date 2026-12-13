import type { HostAppRow } from '../host-apps/contract.ts';
import { DEV_STAND_ZERO_RELEASE_SHA } from '../host-apps/dev-stand-discovery.ts';
import { formatTerminalBytes } from '../terminal/terminal-presentation.ts';
import {
  measuredRowMetric,
  sumMeasuredRowMetric,
  summarizeAppsRowStates,
} from './console-metrics.ts';
import type { AppsRowOrigin } from './console-nodes.ts';
import {
  type AppsNodeActivity,
  formatRowRelease,
  isCompletedOneshot,
} from './console-telemetry.ts';

const APPS_GROUP_KEY_PREFIX = 'group:';

export interface AppsGroupSummary {
  readonly key: string;
  readonly alias: string;
  readonly projectId: string;
  readonly rows: readonly HostAppRow[];
  readonly rowKeys: readonly string[];
  readonly rowOrigins?: readonly (AppsRowOrigin | undefined)[];
  readonly hiddenCompletedRows: readonly HostAppRow[];
  readonly collapsed: boolean;
  readonly environments?: readonly string[];
  readonly nodeIds?: readonly string[];
  readonly hasRemoteRows?: boolean;
  readonly runningCount: number;
  readonly doneCount: number;
  readonly daemonTotal: number;
  readonly failedCount: number;
  readonly pausedCount: number;
  readonly degradedCount: number;
  readonly scheduledCount: number;
  readonly stoppedCount: number;
  readonly missingCount: number;
  readonly unknownCount: number;
  readonly unexpectedCount: number;
  readonly retiredCount: number;
  readonly cpuSum: number | null;
  readonly cpuMeasuredCount: number;
  readonly memorySum: number | null;
  readonly memoryMeasuredCount: number;
  readonly memoryLimitSum: number | null;
  readonly memoryLimitMeasuredCount: number;
  readonly memoryBoundedMeasuredCount: number;
  readonly restartsSum: number | null;
  readonly restartsMeasuredCount: number;
  readonly uptimeMs: number | null;
  readonly release: string;
  readonly latestUpdatedAt: string | null;
}

export type AppsVisibleItem =
  | { readonly kind: 'group'; readonly key: string; readonly group: AppsGroupSummary }
  | {
      readonly kind: 'row';
      readonly key: string;
      readonly row: HostAppRow;
      readonly parentAlias: string | null;
      readonly branch: 'mid' | 'last' | null;
      readonly origin?: AppsRowOrigin;
    };

export function appsGroupKey(alias: string): string {
  return `${APPS_GROUP_KEY_PREFIX}${alias}`;
}

function summarizeAppsGroup(input: {
  readonly alias: string;
  readonly rows: readonly HostAppRow[];
  readonly rowKeys?: readonly string[];
  readonly hiddenCompletedRows?: readonly HostAppRow[];
  readonly collapsed: boolean;
  readonly activity?: AppsNodeActivity;
  readonly origins?: readonly (AppsRowOrigin | undefined)[];
}): AppsGroupSummary {
  const { alias, rows, collapsed, activity } = input;
  const hiddenCompletedRows = input.hiddenCompletedRows ?? [];
  const states = summarizeAppsRowStates(rows, activity, input.origins);
  const cpu = sumMeasuredRowMetric(rows, 'cpuPercent');
  const memory = sumMeasuredRowMetric(rows, 'memoryCurrentBytes');
  let memoryLimitTotal = 0;
  let memoryLimitMeasuredCount = 0;
  let memoryBoundedMeasuredCount = 0;
  let restartsTotal = 0;
  let restartsMeasuredCount = 0;
  let longestUptimeMs: number | null = null;
  let latestUpdatedMs = Number.NEGATIVE_INFINITY;
  let latestUpdatedAt: string | null = null;
  const releases = new Set<string>();

  for (const [index, row] of rows.entries()) {
    const rowActivity = input.origins?.[index]?.isRemote ? undefined : activity;
    const fact = rowActivity?.appFacts.get(row.selector);
    const done = isCompletedOneshot(row, fact, rowActivity);
    if (!done && row.state === 'running' && row.uptimeMs !== null) {
      longestUptimeMs =
        longestUptimeMs === null ? row.uptimeMs : Math.max(longestUptimeMs, row.uptimeMs);
    }

    const measuredMem = measuredRowMetric(row, 'memoryCurrentBytes');
    const measuredLimit = measuredRowMetric(row, 'memoryLimitBytes');
    if (measuredLimit !== null && measuredLimit > 0) {
      memoryLimitTotal += measuredLimit;
      memoryLimitMeasuredCount += 1;
      if (measuredMem !== null) memoryBoundedMeasuredCount += 1;
    }
    if (row.restarts !== null) {
      restartsTotal += row.restarts;
      restartsMeasuredCount += 1;
    }

    const release = formatRowRelease(row, fact);
    if (release !== '—') releases.add(release);

    const updated = fact?.lastDeployAt ?? fact?.activeEnteredAt ?? null;
    if (updated) {
      const ms = Date.parse(updated);
      if (Number.isFinite(ms) && ms > latestUpdatedMs) {
        latestUpdatedMs = ms;
        latestUpdatedAt = updated;
      }
    }
  }

  const release =
    releases.size === 0 ? '—' : releases.size === 1 ? ([...releases][0] ?? '—') : 'mixed';

  const envSet = new Set<string>();
  const nodeSet = new Set<string>();
  let hasRemoteRows = false;
  for (const origin of input.origins ?? []) {
    if (!origin) continue;
    envSet.add(origin.environment);
    nodeSet.add(origin.nodeId);
    if (origin.isRemote) hasRemoteRows = true;
  }

  return {
    key: appsGroupKey(alias),
    alias,
    projectId: rows[0]?.identity.projectId ?? alias,
    rows,
    rowKeys: input.rowKeys ?? rows.map((row) => row.selector),
    ...(input.origins ? { rowOrigins: input.origins } : {}),
    hiddenCompletedRows,
    collapsed,
    ...(envSet.size > 0 ? { environments: [...envSet].sort() } : {}),
    ...(nodeSet.size > 0 ? { nodeIds: [...nodeSet].sort() } : {}),
    ...(hasRemoteRows ? { hasRemoteRows: true } : {}),
    runningCount: states.runningCount,
    doneCount: states.doneCount,
    daemonTotal: states.daemonTotal,
    failedCount: states.failedCount,
    pausedCount: states.pausedCount,
    degradedCount: states.degradedCount,
    scheduledCount: states.scheduledCount,
    stoppedCount: states.stoppedCount,
    missingCount: states.missingCount,
    unknownCount: states.unknownCount,
    unexpectedCount: states.unexpectedCount,
    retiredCount: states.retiredCount,
    cpuSum: cpu.sum,
    cpuMeasuredCount: cpu.measuredCount,
    memorySum: memory.sum,
    memoryMeasuredCount: memory.measuredCount,
    memoryLimitSum: memoryLimitMeasuredCount > 0 ? memoryLimitTotal : null,
    memoryLimitMeasuredCount,
    memoryBoundedMeasuredCount,
    restartsSum: restartsMeasuredCount > 0 ? restartsTotal : null,
    restartsMeasuredCount,
    uptimeMs: longestUptimeMs,
    release,
    latestUpdatedAt,
  };
}

/** Compact CPU cell for a group row; prefixes `≥` whenever the sum covers only part of the group. */
export function formatGroupCpuCell(group: AppsGroupSummary): string {
  if (group.cpuSum === null) return '—';
  const prefix = group.cpuMeasuredCount < group.rows.length ? '≥' : '';
  return `${prefix}${group.cpuSum.toFixed(1)}%`;
}

/** Compact Memory cell for a group row; prefixes `≥` whenever the sum covers only part of the group. */
export function formatGroupMemoryCell(group: AppsGroupSummary): string {
  if (group.memorySum === null) return '—';
  const prefix = group.memoryMeasuredCount < group.rows.length ? '≥' : '';
  return `${prefix}${formatTerminalBytes(group.memorySum)}`;
}

/** Compact Restarts cell for a group row; prefixes `≥` whenever some roles lack restart counts. */
export function formatGroupRestartsCell(group: AppsGroupSummary): string {
  if (group.restartsSum === null) return '—';
  const prefix = group.restartsMeasuredCount < group.rows.length ? '≥' : '';
  return `${prefix}${group.restartsSum}`;
}

/**
 * A row of a development stand. A project's stands are one group whatever the stands are called:
 * a project that splits its roles over two stands is still one project on the node.
 */
function isDevelopmentStandRow(row: HostAppRow): boolean {
  return (
    row.releaseSha === DEV_STAND_ZERO_RELEASE_SHA &&
    row.identity.environment === 'development'
  );
}

/**
 * Group multi-role applications under a foldable summary header while keeping single-role
 * applications as compact 1-line rows. Live daemons appear before completed oneshot jobs.
 */
export function buildVisibleAppsItems(
  rows: readonly HostAppRow[],
  options: {
    readonly grouped: boolean;
    readonly groupBy?: 'alias' | 'project';
    readonly collapsedGroups?: ReadonlySet<string>;
    readonly activity?: AppsNodeActivity;
    readonly expandAll?: boolean;
    readonly showCompletedJobs?: boolean;
    readonly rowKeys?: readonly string[];
    readonly rowOrigins?: ReadonlyMap<string, AppsRowOrigin>;
  },
): AppsVisibleItem[] {
  const showCompletedJobs = options.showCompletedJobs === true;
  const groupBy = options.groupBy ?? 'alias';
  const located = rows.map((row, index) => {
    const key = options.rowKeys?.[index] ?? row.selector;
    const origin = options.rowOrigins?.get(key);
    return { row, key, origin };
  });

  if (!options.grouped) {
    const visible = showCompletedJobs
      ? located
      : located.filter(({ row, origin }) => {
          if (origin?.isRemote) return true;
          const fact = options.activity?.appFacts.get(row.selector);
          return !isCompletedOneshot(row, fact, options.activity);
        });
    return visible.map(({ row, key, origin }) => ({
      kind: 'row',
      key,
      row,
      parentAlias: null,
      branch: null,
      ...(origin ? { origin } : {}),
    }));
  }

  const buckets = new Map<
    string,
    Array<{ row: HostAppRow; key: string; origin?: AppsRowOrigin }>
  >();
  for (const entry of located) {
    const groupId =
      groupBy === 'project' || isDevelopmentStandRow(entry.row)
        ? entry.row.identity.projectId
        : entry.row.alias;
    const existing = buckets.get(groupId);
    if (existing) existing.push(entry);
    else buckets.set(groupId, [entry]);
  }

  const items: AppsVisibleItem[] = [];
  for (const [alias, bucket] of buckets) {
    const activeEntries: typeof bucket = [];
    const completedEntries: typeof bucket = [];
    for (const entry of bucket) {
      const activityForRow = entry.origin?.isRemote ? undefined : options.activity;
      const fact = activityForRow?.appFacts.get(entry.row.selector);
      if (isCompletedOneshot(entry.row, fact, activityForRow)) {
        completedEntries.push(entry);
      } else {
        activeEntries.push(entry);
      }
    }
    if (groupBy === 'project') {
      activeEntries.sort(
        (left, right) =>
          (left.origin?.environment ?? left.row.identity.environment).localeCompare(
            right.origin?.environment ?? right.row.identity.environment,
          ) ||
          (left.origin?.nodeId ?? '').localeCompare(right.origin?.nodeId ?? '') ||
          left.row.process.localeCompare(right.row.process),
      );
    }
    const ordered = showCompletedJobs
      ? [...activeEntries, ...completedEntries]
      : [...activeEntries];
    const hiddenCompletedRows = showCompletedJobs
      ? []
      : completedEntries.map((entry) => entry.row);
    if (ordered.length === 0) continue;
    if (ordered.length === 1 && hiddenCompletedRows.length === 0) {
      const only = ordered[0];
      if (only) {
        items.push({
          kind: 'row',
          key: only.key,
          row: only.row,
          parentAlias: null,
          branch: null,
          ...(only.origin ? { origin: only.origin } : {}),
        });
      }
      continue;
    }

    const collapsed = !options.expandAll && options.collapsedGroups?.has(alias) === true;
    const group = summarizeAppsGroup({
      alias,
      rows: ordered.map((entry) => entry.row),
      rowKeys: ordered.map((entry) => entry.key),
      hiddenCompletedRows,
      collapsed,
      activity: options.activity,
      origins: ordered.map((entry) => entry.origin),
    });
    items.push({ kind: 'group', key: group.key, group });
    if (!collapsed) {
      for (const [index, entry] of ordered.entries()) {
        items.push({
          kind: 'row',
          key: entry.key,
          row: entry.row,
          parentAlias: alias,
          branch: index === ordered.length - 1 ? 'last' : 'mid',
          ...(entry.origin ? { origin: entry.origin } : {}),
        });
      }
    }
  }
  return items;
}

type AppsGroupStateSeverity = 'bad' | 'warn' | 'good' | 'done' | 'muted';

/** Concise group state summary shared by live TUI and static plain tables. */
export function describeAppsGroupState(
  group: AppsGroupSummary,
  compact = true,
): { readonly text: string; readonly severity: AppsGroupStateSeverity } {
  if (group.failedCount > 0) {
    const text = compact
      ? `✖ ${group.failedCount} fail`
      : `✖ ${group.failedCount} fail · ${group.runningCount}/${group.daemonTotal}`;
    return { text, severity: 'bad' };
  }
  if (group.missingCount > 0) {
    const text = compact
      ? `◌ ${group.missingCount} miss`
      : `◌ ${group.missingCount} missing`;
    return { text, severity: 'bad' };
  }
  if (group.unexpectedCount > 0) {
    const text = compact
      ? `! ${group.unexpectedCount} unexp`
      : `! ${group.unexpectedCount} unexpected`;
    return { text, severity: 'bad' };
  }
  if (group.unknownCount > 0) {
    const text = compact
      ? `? ${group.unknownCount} unk`
      : `? ${group.unknownCount} unknown`;
    return { text, severity: 'warn' };
  }
  if (group.degradedCount > 0) {
    return {
      text: `▲ ${group.runningCount}/${group.daemonTotal}`,
      severity: 'warn',
    };
  }
  if (group.daemonTotal > 0 && group.runningCount === group.daemonTotal) {
    let suffix = '';
    if (group.doneCount > 0 && group.scheduledCount > 0) {
      suffix = compact
        ? ` +${group.doneCount + group.scheduledCount}`
        : ` +${group.doneCount}✓ +${group.scheduledCount}◷`;
    } else if (group.doneCount > 0) {
      suffix = ` +${group.doneCount}✓`;
    } else if (group.scheduledCount > 0) {
      suffix = ` +${group.scheduledCount}◷`;
    }
    return {
      text: `● ${group.runningCount}/${group.daemonTotal}${suffix}`,
      severity: 'good',
    };
  }
  if (group.runningCount > 0) {
    return {
      text: `◐ ${group.runningCount}/${group.daemonTotal}`,
      severity: 'warn',
    };
  }
  if (group.pausedCount > 0) {
    return {
      text:
        group.pausedCount === group.daemonTotal
          ? '❚❚ paused'
          : `❚❚ ${group.pausedCount}/${group.daemonTotal}`,
      severity: 'warn',
    };
  }
  if (group.daemonTotal === 0 && group.scheduledCount > 0) {
    return { text: `◷ ${group.scheduledCount} sched`, severity: 'done' };
  }
  if (group.daemonTotal === 0 && group.doneCount > 0) {
    return { text: `✓ ${group.doneCount} done`, severity: 'done' };
  }
  if (group.daemonTotal === 0 && group.retiredCount > 0) {
    return {
      text: compact ? `○ ${group.retiredCount} ret` : `○ ${group.retiredCount} retired`,
      severity: 'muted',
    };
  }
  const schedSuffix =
    group.scheduledCount > 0 && !compact ? ` +${group.scheduledCount}◷` : '';
  return { text: `○ 0/${group.daemonTotal}${schedSuffix}`, severity: 'muted' };
}
