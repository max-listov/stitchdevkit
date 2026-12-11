import type { HostAppRow, HostAppsSnapshot } from '../host-apps/contract.ts';
import { DEV_STAND_ZERO_RELEASE_SHA } from '../host-apps/dev-stand-discovery.ts';
import { describeHostAppsOwnership } from '../host-apps/ownership.ts';
import { describeHostAppRelease } from '../host-apps/product-release.ts';
import {
  clipTerminalText,
  formatTerminalBytes,
  formatTerminalDuration,
  sanitizeTerminalText,
  terminalWidth,
} from '../terminal/terminal-presentation.ts';
import {
  measuredRowMetric,
  partitionCompletedOneshots,
  sumMeasuredRowMetric,
  summarizeAppsRowStates,
} from './console-metrics.ts';
import {
  type AppsNodeActivity,
  type AppsPauseFact,
  type AppsRowNodeFact,
  formatRowRelease,
  isCompletedOneshot,
} from './console-telemetry.ts';
import {
  buildVisibleAppsItems,
  describeAppsGroupState,
  formatGroupCpuCell,
  formatGroupMemoryCell,
  formatGroupRestartsCell,
} from './console-tree.ts';

export function matchHostAppsRows(
  snapshot: HostAppsSnapshot,
  target: string,
): HostAppRow[] {
  return snapshot.rows.filter(
    (row) =>
      row.selector === target ||
      row.alias === target ||
      `${row.alias}/${row.process}` === target,
  );
}

export function appsApplicationLabel(row: HostAppRow): string {
  return `${row.alias}/${row.process}`;
}

/** Human-readable CPU time from exact uint64 nanoseconds; never folds missing values to zero. */
export function formatTerminalNanoseconds(exact: string | null): string {
  if (exact === null || !/^\d+$/.test(exact)) return '—';
  const ns = BigInt(exact);
  if (ns === 0n) return '0ms';
  if (ns < 1_000_000n) return `${ns / 1_000n}us`;
  if (ns < 1_000_000_000n) return `${(Number(ns) / 1_000_000).toFixed(1)}ms`;
  if (ns < 60_000_000_000n) return `${(Number(ns) / 1_000_000_000).toFixed(2)}s`;
  const totalSeconds = Number(ns / 1_000_000_000n);
  if (totalSeconds < 3_600) {
    return `${Math.floor(totalSeconds / 60)}m ${totalSeconds % 60}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  return `${Math.floor(totalMinutes / 60)}h ${totalMinutes % 60}m`;
}

/** Deterministic compact age relative to `nowMs` (anchored to snapshot capture time). */
export function formatRelativeAge(
  isoInstant: string | null | undefined,
  nowMs: number,
): string {
  if (!isoInstant) return '—';
  const parsed = Date.parse(isoInstant);
  if (!Number.isFinite(parsed) || !Number.isFinite(nowMs)) return '—';
  const deltaSeconds = Math.floor((nowMs - parsed) / 1_000);
  if (deltaSeconds < 1) return 'now';
  if (deltaSeconds < 60) return `${deltaSeconds}s ago`;
  const minutes = Math.floor(deltaSeconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return isoInstant.slice(0, 10);
}

export function appsRowTerminalFields(
  row: HostAppRow,
  fact?: AppsRowNodeFact,
  nowMs?: number,
) {
  const referenceMs = nowMs ?? Date.now();
  const cpu = measuredRowMetric(row, 'cpuPercent');
  const mem = measuredRowMetric(row, 'memoryCurrentBytes');
  return {
    application: appsApplicationLabel(row),
    state: row.state,
    pid: row.pid === null ? '—' : row.pid.toString(),
    cpu: cpu === null ? '—' : `${cpu.toFixed(1)}%`,
    memory: formatTerminalBytes(mem),
    restarts: row.restarts === null ? '—' : row.restarts.toString(),
    uptime: formatTerminalDuration(row.uptimeMs),
    release: formatRowRelease(row, fact),
    updated: formatRelativeAge(fact?.lastDeployAt ?? fact?.activeEnteredAt, referenceMs),
  };
}

function trafficDetailLine(traffic: HostAppRow['traffic']): string[] {
  if (!traffic) return [];
  if (traffic.via === 'direct') return ['Traffic    direct'];
  if (traffic.via === 'unavailable')
    return [`Traffic    unavailable · ${traffic.reason}`];
  const summary = traffic.routes
    .map((route) => `${route.route}:${route.slot}${route.draining ? ' (draining)' : ''}`)
    .join(', ');
  return [`Traffic    switch · ${summary || 'no routes'}`];
}

function detailedReleaseLabel(row: HostAppRow, fact?: AppsRowNodeFact): string {
  if (row.productRelease || row.releaseSha !== DEV_STAND_ZERO_RELEASE_SHA)
    return describeHostAppRelease(row);
  if (fact?.productRelease) return fact.productRelease;
  if (fact?.source === 'dev-stand')
    return fact.runtime ? `dev-stand · ${fact.runtime}` : 'dev-stand';
  if (fact?.source === 'quick-run')
    return fact.runtime ? `quick-run · ${fact.runtime}` : 'quick-run';
  return describeHostAppRelease(row);
}

export function appsRowDetails(
  row: HostAppRow | undefined,
  fact?: AppsRowNodeFact,
  pause?: AppsPauseFact,
  nowMs?: number,
): string[] {
  if (!row) return ['No application selected'];
  const referenceMs = nowMs ?? Date.now();
  const application = row.application;
  const applicationState = application
    ? application.state.status === 'observed'
      ? application.state.value.schema === 'managed-application-runtime-snapshot-state/v1'
        ? `${application.state.value.snapshot.health} · ${application.state.value.snapshot.lifecycle}`
        : `${application.state.value.readiness} · ${application.state.value.lifecycle.status}`
      : `unknown · ${application.state.reason}`
    : 'not declared';
  const timingLines: string[] = [];
  if (fact?.lastDeployAt) {
    timingLines.push(
      `Deployed   ${formatRelativeAge(fact.lastDeployAt, referenceMs)} (${fact.lastDeployAt.slice(0, 19).replace('T', ' ')}Z)`,
    );
  } else if (fact?.activeEnteredAt) {
    timingLines.push(
      `Started    ${formatRelativeAge(fact.activeEnteredAt, referenceMs)} (${fact.activeEnteredAt.slice(0, 19).replace('T', ' ')}Z)`,
    );
  }
  return [
    `${appsApplicationLabel(row)} · ${row.state}`,
    ...(pause
      ? [
          `Pause      ${pause.reason}${pause.pausedAt ? ` · ${formatRelativeAge(pause.pausedAt, referenceMs)}` : ''}`,
        ]
      : []),
    `Selector   ${row.selector}`,
    `Runtime    ${row.contract}${fact?.runtime ? ` · ${fact.runtime}` : ''}`,
    ...(row.unit ? [`Unit       ${row.unit}`] : []),
    `Release    ${detailedReleaseLabel(row, fact)}`,
    ...timingLines,
    `PID        ${row.pid ?? '—'}`,
    `Uptime     ${formatTerminalDuration(row.uptimeMs)}`,
    `Restarts   ${row.restarts ?? '—'}${row.nextRestartDelayMs != null && row.nextRestartDelayMs > 0 ? ` · next after ${formatTerminalDuration(row.nextRestartDelayMs)}` : ''}`,
    `CPU        ${row.cpuPercent === null ? '—' : `${row.cpuPercent.toFixed(1)}%`} · ${row.metricEvidence.cpuPercent.status}`,
    `CPU total  ${formatTerminalNanoseconds(row.cpuUsageNSecExact)} · ${row.metricEvidence.cpuUsageNSec.status}`,
    `Memory     ${formatTerminalBytes(row.memoryCurrentBytes)} · ${row.metricEvidence.memoryCurrentBytes.status}`,
    `Peak       ${formatTerminalBytes(row.memoryPeakBytes)} · ${row.metricEvidence.memoryPeakBytes.status}`,
    `Limit      ${formatTerminalBytes(row.memoryLimitBytes)} · ${row.metricEvidence.memoryLimitBytes.status}`,
    ...trafficDetailLine(row.traffic),
    ...(fact && fact.ports.length > 0 ? [`Ports      ${fact.ports.join(', ')}`] : []),
    ...(fact && fact.routes.length > 0 ? [`Routes     ${fact.routes.join(', ')}`] : []),
    `Incident   ${row.incident ?? 'none'}`,
    ...(fact?.lastFailureKind
      ? [
          `Last fail  ${fact.lastFailureKind}${fact.lastFailureAt ? ` · ${formatRelativeAge(fact.lastFailureAt, referenceMs)}` : ''}`,
        ]
      : []),
    ...scheduleDetails(row.schedule),
    `App state  ${applicationState}`,
  ].map(sanitizeTerminalText);
}

/** A scheduled role's timer, its next run and how its last run ended. */
function scheduleDetails(schedule: HostAppRow['schedule']): string[] {
  if (!schedule) return [];
  const last = schedule.lastRun;
  return [
    `Schedule   ${schedule.timer} · ${schedule.armed ? 'armed' : 'not armed'}${schedule.running ? ' · running now' : ''} · next ${schedule.nextRunAt ?? 'unknown'}`,
    `Last run   ${
      last
        ? `${last.result} (${last.exitCode} ${last.exitStatus}) · ended ${last.finishedAt}${last.durationMs === null ? '' : ` after ${formatTerminalDuration(last.durationMs)}`}`
        : 'none yet'
    }`,
  ];
}

function total(
  rows: readonly HostAppRow[],
  metric: 'cpuPercent' | 'memoryCurrentBytes',
): string {
  const { sum, measuredCount } = sumMeasuredRowMetric(rows, metric);
  if (sum === null) return 'unknown · 0 measured';
  return `${metric === 'cpuPercent' ? `${sum.toFixed(1)}%` : formatTerminalBytes(sum)} · ${measuredCount}/${rows.length} measured`;
}

export function appsSnapshotSummary(
  snapshot: HostAppsSnapshot,
  activity?: AppsNodeActivity,
  showCompletedJobs = false,
): string[] {
  const adapters =
    [...new Set(snapshot.rows.map((row) => row.contract))].join(' + ') ||
    'no runtime evidence';
  const { activeRows, completedRows } = partitionCompletedOneshots(
    snapshot.rows,
    activity,
  );
  const rows = showCompletedJobs ? snapshot.rows : activeRows;
  const hiddenDone = showCompletedJobs ? 0 : completedRows.length;
  const states = summarizeAppsRowStates(rows, activity);
  const counts = [
    `${states.total} processes`,
    `${states.runningCount} running`,
    ...(states.doneCount > 0 ? [`${states.doneCount} done`] : []),
    ...(states.pausedCount > 0 ? [`${states.pausedCount} paused`] : []),
    ...(states.stoppedCount > 0 ? [`${states.stoppedCount} stopped`] : []),
    ...(states.scheduledCount > 0 ? [`${states.scheduledCount} sched`] : []),
    ...(states.degradedCount > 0 ? [`${states.degradedCount} degraded`] : []),
    ...(states.failedCount > 0 ? [`${states.failedCount} failed`] : []),
    ...(states.missingCount > 0 ? [`${states.missingCount} missing`] : []),
    ...(states.unknownCount > 0 ? [`${states.unknownCount} unknown`] : []),
    ...(states.unexpectedCount > 0 ? [`${states.unexpectedCount} unexpected`] : []),
    ...(states.retiredCount > 0 ? [`${states.retiredCount} retired`] : []),
    ...(hiddenDone > 0 ? [`${hiddenDone} init hidden`] : []),
    `inventory ${snapshot.outcome}`,
  ].join(' · ');
  return [
    `${snapshot.node?.nodeId ?? 'node identity unavailable'} · engine ${snapshot.nodePlane?.engineVersion ?? 'unknown'} · ${snapshot.engineFreshness?.status ?? 'freshness unknown'}`,
    counts,
    `CPU ${total(rows, 'cpuPercent')}  MEM ${total(rows, 'memoryCurrentBytes')}`,
    `${adapters} · rev ${snapshot.catalogRevision} · captured ${snapshot.capturedAt}`,
  ].map(sanitizeTerminalText);
}

interface PlainSnapshotRow {
  readonly application: string;
  readonly state: string;
  readonly pid: string;
  readonly cpu: string;
  readonly memory: string;
  readonly restarts: string;
  readonly uptime: string;
  readonly release: string;
  readonly updated: string;
}

interface SnapshotTableColumn {
  readonly label: string;
  readonly align: 'left' | 'right';
  readonly minWidth: number;
  readonly value: (fields: PlainSnapshotRow) => string;
}

function snapshotColumnsForWidth(width: number): readonly SnapshotTableColumn[] {
  const col = (
    label: string,
    align: 'left' | 'right',
    minWidth: number,
    key: keyof PlainSnapshotRow,
  ): SnapshotTableColumn => ({ label, align, minWidth, value: (fields) => fields[key] });
  const base = col('APP / PROCESS', 'left', 14, 'application');
  const state = col('STATE', 'left', 7, 'state');
  const pid = col('PID', 'right', 5, 'pid');
  const cpu = col('CPU', 'right', 5, 'cpu');
  const memory = col('MEMORY', 'right', 6, 'memory');
  const restarts = col('↺', 'right', 2, 'restarts');
  const uptime = col('UPTIME', 'right', 6, 'uptime');
  const release = col('RELEASE', 'left', 7, 'release');
  if (width < 58) return [base, state, memory, uptime];
  if (width < 88) return [base, state, cpu, memory, restarts, uptime];
  return [base, state, pid, cpu, memory, restarts, uptime, release];
}

function fitPlainCell(text: string, width: number, align: 'left' | 'right'): string {
  const clean = sanitizeTerminalText(text);
  const clipped =
    terminalWidth(clean) > width
      ? width > 1
        ? `${clipTerminalText(clean, width - 1)}…`
        : clipTerminalText(clean, width)
      : clean;
  const pad = ' '.repeat(Math.max(0, width - terminalWidth(clipped)));
  return align === 'right' ? `${pad}${clipped}` : `${clipped}${pad}`;
}

function renderPlainBorderedTable(
  snapshot: HostAppsSnapshot,
  width: number,
  activity?: AppsNodeActivity,
  grouped = true,
  showCompletedJobs = false,
): string[] {
  const capturedMs = Date.parse(snapshot.capturedAt);
  const referenceMs = Number.isFinite(capturedMs) ? capturedMs : 0;
  const columns = snapshotColumnsForWidth(width);
  const items = buildVisibleAppsItems(snapshot.rows, {
    grouped,
    activity,
    expandAll: true,
    showCompletedJobs,
  });
  const rows = items.map((item) => {
    if (item.kind === 'group') {
      const { group } = item;
      const roleCount = group.rows.length;
      return {
        application: `▼ ${group.alias}`,
        state: describeAppsGroupState(group, true).text,
        pid: roleCount < 10 ? `${roleCount} roles` : `${roleCount} rls`,
        cpu: formatGroupCpuCell(group),
        memory: formatGroupMemoryCell(group),
        restarts: formatGroupRestartsCell(group),
        uptime: formatTerminalDuration(group.uptimeMs),
        release: group.release,
        updated: formatRelativeAge(group.latestUpdatedAt, referenceMs),
      };
    }
    const fact = activity?.appFacts.get(item.row.selector);
    const pause = item.row.unit ? activity?.pausedUnits.get(item.row.unit) : undefined;
    const fields = appsRowTerminalFields(item.row, fact, referenceMs);
    const done = isCompletedOneshot(item.row, fact, activity);
    const state = done
      ? 'done (oneshot)'
      : item.row.state === 'stopped' && pause
        ? 'paused'
        : fields.state;
    const application =
      item.branch === 'last'
        ? `└─ ${item.row.process}`
        : item.branch === 'mid'
          ? `├─ ${item.row.process}`
          : fields.application;
    return { ...fields, application, state };
  });
  const natural = columns.map((column) =>
    Math.max(
      column.minWidth,
      terminalWidth(column.label),
      ...rows.map((fields) => terminalWidth(sanitizeTerminalText(column.value(fields)))),
    ),
  );
  const borderOverhead = columns.length * 3 + 1;
  const budget = Math.max(columns.length, width - borderOverhead);
  const widths = [...natural];
  let excess = widths.reduce((sum, entry) => sum + entry, 0) - budget;
  for (const shrinkIndex of [0, widths.length - 1, 1]) {
    if (excess <= 0) break;
    const col = columns[shrinkIndex];
    const current = widths[shrinkIndex];
    if (!col || current === undefined) continue;
    const reducible = Math.max(0, current - col.minWidth);
    const take = Math.min(excess, reducible);
    widths[shrinkIndex] = current - take;
    excess -= take;
  }
  while (excess > 0) {
    let shrunk = false;
    for (let index = 0; index < widths.length && excess > 0; index += 1) {
      const current = widths[index] ?? 1;
      if (current > 1) {
        widths[index] = current - 1;
        excess -= 1;
        shrunk = true;
      }
    }
    if (!shrunk) break;
  }
  const top = `╭${widths.map((w) => '─'.repeat(w + 2)).join('┬')}╮`;
  const mid = `├${widths.map((w) => '─'.repeat(w + 2)).join('┼')}┤`;
  const bot = `╰${widths.map((w) => '─'.repeat(w + 2)).join('┴')}╯`;
  const header = `│${columns
    .map(
      (column, index) =>
        ` ${fitPlainCell(column.label, widths[index] ?? 1, column.align)} `,
    )
    .join('│')}│`;
  const dataLines =
    rows.length === 0
      ? [
          `│ ${fitPlainCell(
            'No processes in this captured inventory',
            Math.max(
              1,
              widths.reduce((sum, entry) => sum + entry + 3, -3),
            ),
            'left',
          )} │`,
        ]
      : rows.map(
          (fields) =>
            `│${columns
              .map(
                (column, index) =>
                  ` ${fitPlainCell(column.value(fields), widths[index] ?? 1, column.align)} `,
              )
              .join('│')}│`,
        );
  return [top, header, mid, ...dataLines, bot];
}

export function renderAppsSnapshot(
  snapshot: HostAppsSnapshot,
  options: {
    width?: number;
    details?: boolean;
    grouped?: boolean;
    showCompletedJobs?: boolean;
    activity?: AppsNodeActivity;
  } = {},
): string {
  const width = options.width ?? 120;
  const capturedMs = Date.parse(snapshot.capturedAt);
  const referenceMs = Number.isFinite(capturedMs) ? capturedMs : 0;
  const showCompletedJobs = options.showCompletedJobs ?? false;
  const firstRow = snapshot.rows[0];
  const bodyLines = options.details
    ? appsRowDetails(
        firstRow,
        firstRow ? options.activity?.appFacts.get(firstRow.selector) : undefined,
        firstRow?.unit ? options.activity?.pausedUnits.get(firstRow.unit) : undefined,
        referenceMs,
      )
    : renderPlainBorderedTable(
        snapshot,
        width,
        options.activity,
        options.grouped ?? true,
        showCompletedJobs,
      );
  return `${[
    ...appsSnapshotSummary(
      snapshot,
      options.activity,
      options.details || showCompletedJobs,
    ),
    '',
    ...bodyLines,
    ...snapshot.errors.map(
      (error) => `Attention: ${error.deployment} · ${error.outcome}`,
    ),
    ...describeHostAppsOwnership(snapshot.ownership),
  ]
    .map((line) => clipTerminalText(sanitizeTerminalText(line), width))
    .join('\n')}\n`;
}

function evidenceLines(value: unknown, prefix = '', depth = 0): string[] {
  if (value === null || value === undefined) return [`${prefix}unknown`];
  if (Array.isArray(value))
    return value.length
      ? value.flatMap((item, index) =>
          evidenceLines(item, `${prefix}${index + 1}. `, depth + 1),
        )
      : [`${prefix}none`];
  if (typeof value === 'object')
    return Object.entries(value).flatMap(([key, item]) =>
      key === 'schema'
        ? []
        : evidenceLines(
            item,
            `${'  '.repeat(Math.min(depth, 5))}${prefix}${key}: `,
            depth + 1,
          ),
    );
  return [`${prefix}${String(value)}`];
}

/** Typed command results have a plain owner-readable projection; raw JSON remains explicit. */
export function renderAppsEvidence(value: unknown): string {
  return `${evidenceLines(value).map(sanitizeTerminalText).join('\n')}\n`;
}
