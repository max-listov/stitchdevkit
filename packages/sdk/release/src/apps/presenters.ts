import type { HostAppRow, HostAppsSnapshot } from '../host-apps/contract.ts';
import { describeHostAppsOwnership } from '../host-apps/ownership.ts';
import { describeHostAppRelease } from '../host-apps/product-release.ts';
import {
  clipTerminalText,
  formatTerminalBytes,
  formatTerminalDuration,
  sanitizeTerminalText,
  terminalWidth,
} from '../terminal/terminal-presentation.ts';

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

export function appsRowTerminalFields(row: HostAppRow) {
  return {
    application: appsApplicationLabel(row),
    state: row.state,
    pid: row.pid?.toString() ?? 'unknown',
    cpu: row.cpuPercent === null ? 'unknown' : `${row.cpuPercent.toFixed(1)}%`,
    memory: formatTerminalBytes(row.memoryCurrentBytes),
    restarts: row.restarts?.toString() ?? 'unknown',
    uptime: formatTerminalDuration(row.uptimeMs),
    release: describeHostAppRelease(row),
  };
}

export function appsRowDetails(row: HostAppRow | undefined): string[] {
  if (!row) return ['No application selected'];
  const application = row.application;
  const applicationState = application
    ? application.state.status === 'observed'
      ? application.state.value.schema === 'managed-application-runtime-snapshot-state/v1'
        ? `${application.state.value.snapshot.health} · ${application.state.value.snapshot.lifecycle}`
        : `${application.state.value.readiness} · ${application.state.value.lifecycle.status}`
      : `unknown · ${application.state.reason}`
    : 'not declared';
  return [
    `${appsApplicationLabel(row)} · ${row.state}`,
    `Selector   ${row.selector}`,
    `Runtime    ${row.contract}`,
    `Release    ${describeHostAppRelease(row)}`,
    `PID        ${row.pid ?? 'unknown'}`,
    `Uptime     ${formatTerminalDuration(row.uptimeMs)}`,
    `Restarts   ${row.restarts ?? 'unknown'}${row.nextRestartDelayMs != null ? ` · next after ${formatTerminalDuration(row.nextRestartDelayMs)}` : ''}`,
    `CPU        ${row.cpuPercent === null ? 'unknown' : `${row.cpuPercent.toFixed(1)}%`} · ${row.metricEvidence.cpuPercent.status}`,
    `CPU total  ${row.cpuUsageNSecExact ?? 'unknown'} · ${row.metricEvidence.cpuUsageNSec.status}`,
    `Memory     ${formatTerminalBytes(row.memoryCurrentBytes)} · ${row.metricEvidence.memoryCurrentBytes.status}`,
    `Peak       ${formatTerminalBytes(row.memoryPeakBytes)} · ${row.metricEvidence.memoryPeakBytes.status}`,
    `Limit      ${formatTerminalBytes(row.memoryLimitBytes)} · ${row.metricEvidence.memoryLimitBytes.status}`,
    `Incident   ${row.incident ?? 'none'}`,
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

function total(rows: HostAppRow[], metric: 'cpuPercent' | 'memoryCurrentBytes'): string {
  const measured = rows.filter(
    (row) => row[metric] !== null && row.metricEvidence[metric].status === 'measured',
  );
  if (!measured.length) return 'unknown · 0 measured';
  const value = measured.reduce((sum, row) => sum + (row[metric] ?? 0), 0);
  return `${metric === 'cpuPercent' ? `${value.toFixed(1)}%` : formatTerminalBytes(value)} · ${measured.length}/${rows.length} measured`;
}

export function appsSnapshotSummary(snapshot: HostAppsSnapshot): string[] {
  const adapters =
    [...new Set(snapshot.rows.map((row) => row.contract))].join(' + ') ||
    'no runtime evidence';
  return [
    `${snapshot.node?.nodeId ?? 'node identity unavailable'} · engine ${snapshot.nodePlane?.engineVersion ?? 'unknown'} · ${snapshot.engineFreshness?.status ?? 'freshness unknown'}`,
    `${snapshot.rows.length} processes · ${snapshot.rows.filter((row) => row.state === 'running').length} running · inventory ${snapshot.outcome}`,
    `CPU ${total(snapshot.rows, 'cpuPercent')}  MEM ${total(snapshot.rows, 'memoryCurrentBytes')}`,
    `${adapters} · rev ${snapshot.catalogRevision} · captured ${snapshot.capturedAt}`,
  ].map(sanitizeTerminalText);
}

export function renderAppsSnapshot(
  snapshot: HostAppsSnapshot,
  options: { width?: number; details?: boolean } = {},
): string {
  const width = options.width ?? 120;
  const columns =
    width < 75
      ? ['APP / PROCESS', 'STATE', 'MEMORY', 'UP']
      : ['APP / PROCESS', 'STATE', 'PID', 'CPU', 'MEMORY', 'UP', 'RELEASE'];
  const values = [
    columns,
    ...snapshot.rows.map((row) => {
      const fields = appsRowTerminalFields(row);
      return width < 75
        ? [fields.application, fields.state, fields.memory, fields.uptime]
        : [
            fields.application,
            fields.state,
            fields.pid,
            fields.cpu,
            fields.memory,
            fields.uptime,
            fields.release,
          ];
    }),
  ];
  const widths = columns.map((_, index) =>
    Math.max(
      ...values.map((value) => terminalWidth(sanitizeTerminalText(value[index] ?? ''))),
    ),
  );
  const lines = values.map((row) =>
    row
      .map((cell, index) => {
        const text = sanitizeTerminalText(cell);
        return `${text}${' '.repeat(Math.max(0, (widths[index] ?? 0) - terminalWidth(text)))}`;
      })
      .join('  ')
      .trimEnd(),
  );
  return `${[
    ...appsSnapshotSummary(snapshot),
    '',
    ...(options.details ? appsRowDetails(snapshot.rows[0]) : lines),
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
