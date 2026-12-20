import type { HostAppRow, HostAppsSnapshot } from '../host-apps/contract.ts';
import { DEV_STAND_ZERO_RELEASE_SHA } from '../host-apps/dev-stand-discovery.ts';
import { describeHostAppsOwnership } from '../host-apps/ownership.ts';
import { describeHostAppRelease } from '../host-apps/product-release.ts';
import {
  formatTerminalBytes,
  formatTerminalDuration,
  sanitizeTerminalText,
} from '../terminal/terminal-presentation.ts';
import { isCollapsedAdHocRow } from './console-group-identity.ts';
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
  return isCollapsedAdHocRow(row) ? row.alias : `${row.alias}/${row.process}`;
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

/** Format the non-release origin/environment badge shared by `appsRowDetails` and the TUI inspector. */
export function nonReleaseOriginLabel(
  row: Pick<HostAppRow, 'management' | 'identity'>,
  fact?: Pick<AppsRowNodeFact, 'source'>,
): string | null {
  if (row.management === 'declared' || fact?.source === 'dev-stand') {
    return row.identity.environment === 'development'
      ? 'dev-stand'
      : `dev-stand (${row.identity.environment})`;
  }
  if (
    row.management === 'ad-hoc' ||
    fact?.source === 'ad-hoc' ||
    fact?.source === 'quick-run'
  ) {
    const env =
      row.identity.environment === 'quick-run' ? 'local' : row.identity.environment;
    return `ad-hoc (${env})`;
  }
  return null;
}

function detailedReleaseLabel(row: HostAppRow, fact?: AppsRowNodeFact): string {
  if (row.productRelease || row.releaseSha !== DEV_STAND_ZERO_RELEASE_SHA)
    return describeHostAppRelease(row);
  if (fact?.productRelease) return fact.productRelease;
  const originLabel = nonReleaseOriginLabel(row, fact);
  if (originLabel !== null) {
    return fact?.runtime ? `${originLabel} · ${fact.runtime}` : originLabel;
  }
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

function appsSnapshotSummary(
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

const COMPACT_SNAPSHOT_HEADER = [
  'APP',
  'STATE',
  'PID',
  'CPU',
  'MEM',
  'RESTARTS',
  'UPTIME',
  'RELEASE',
].join('\t');

/**
 * Render one flat tab-separated line per visible process without box-drawing
 * frames or column padding so pipes, scripts, and coding agents read compact,
 * deterministic output with zero truncation.
 */
function renderPlainCompactList(
  snapshot: HostAppsSnapshot,
  activity?: AppsNodeActivity,
  showCompletedJobs = false,
): string[] {
  const capturedMs = Date.parse(snapshot.capturedAt);
  const referenceMs = Number.isFinite(capturedMs) ? capturedMs : 0;
  const { activeRows, completedRows } = partitionCompletedOneshots(
    snapshot.rows,
    activity,
  );
  const visibleRows = showCompletedJobs ? [...activeRows, ...completedRows] : activeRows;
  if (visibleRows.length === 0) {
    return ['No processes in this captured inventory'];
  }
  const labelCounts = new Map<string, number>();
  for (const row of visibleRows) {
    const label = appsApplicationLabel(row);
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  }
  const dataLines = visibleRows.map((row) => {
    const fact = activity?.appFacts.get(row.selector);
    const pause = row.unit ? activity?.pausedUnits.get(row.unit) : undefined;
    const fields = appsRowTerminalFields(row, fact, referenceMs);
    const done = isCompletedOneshot(row, fact, activity);
    const state = done
      ? 'done (oneshot)'
      : row.state === 'stopped' && pause
        ? 'paused'
        : fields.state;
    const application =
      (labelCounts.get(fields.application) ?? 0) > 1 ? row.selector : fields.application;
    return [
      application,
      state,
      fields.pid,
      fields.cpu,
      fields.memory,
      fields.restarts,
      fields.uptime,
      fields.release,
    ]
      .map(sanitizeTerminalText)
      .join('\t');
  });
  return [COMPACT_SNAPSHOT_HEADER, ...dataLines];
}

export function renderAppsSnapshot(
  snapshot: HostAppsSnapshot,
  options: {
    details?: boolean;
    showCompletedJobs?: boolean;
    activity?: AppsNodeActivity;
  } = {},
): string {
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
    : renderPlainCompactList(snapshot, options.activity, showCompletedJobs);
  const summaryLines = appsSnapshotSummary(
    snapshot,
    options.activity,
    options.details || showCompletedJobs,
  );
  const footerLines = [
    ...snapshot.errors.map(
      (error) => `Attention: ${error.deployment} · ${error.outcome}`,
    ),
    ...describeHostAppsOwnership(snapshot.ownership),
  ].map(sanitizeTerminalText);
  return `${[...summaryLines, '', ...bodyLines, ...footerLines].join('\n')}\n`;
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
