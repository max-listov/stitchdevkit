import type { HostAppRow } from '../host-apps/contract.ts';
import type { AppsRowOrigin } from './console-nodes.ts';
import { type AppsNodeActivity, isCompletedOneshot } from './console-telemetry.ts';

type MeasuredNumericMetric = 'cpuPercent' | 'memoryCurrentBytes' | 'memoryLimitBytes';

/** Return the numeric metric only when its evidence status is explicitly `measured`. */
export function measuredRowMetric(
  row: HostAppRow,
  metric: MeasuredNumericMetric,
): number | null {
  const value = row[metric];
  if (value === null || row.metricEvidence[metric].status !== 'measured') return null;
  return value;
}

/** Aggregate a measured numeric metric across rows without folding unmeasured values into zero. */
export function sumMeasuredRowMetric(
  rows: readonly HostAppRow[],
  metric: MeasuredNumericMetric,
): { readonly sum: number | null; readonly measuredCount: number } {
  let total = 0;
  let measuredCount = 0;
  for (const row of rows) {
    const value = measuredRowMetric(row, metric);
    if (value === null) continue;
    total += value;
    measuredCount += 1;
  }
  return { sum: measuredCount > 0 ? total : null, measuredCount };
}

type AppsRowCategory =
  | 'running'
  | 'done'
  | 'scheduled'
  | 'paused'
  | 'stopped'
  | 'degraded'
  | 'failed'
  | 'missing'
  | 'unknown'
  | 'unexpected'
  | 'retired';

interface AppsStateCounts {
  readonly total: number;
  readonly runningCount: number;
  readonly doneCount: number;
  readonly scheduledCount: number;
  readonly pausedCount: number;
  readonly stoppedCount: number;
  readonly degradedCount: number;
  readonly failedCount: number;
  readonly missingCount: number;
  readonly unknownCount: number;
  readonly unexpectedCount: number;
  readonly retiredCount: number;
  readonly daemonTotal: number;
}

function classifyAppsRow(row: HostAppRow, activity?: AppsNodeActivity): AppsRowCategory {
  const fact = activity?.appFacts.get(row.selector);
  const paused = row.unit ? activity?.pausedUnits.has(row.unit) === true : false;
  switch (row.state) {
    case 'running':
      return isCompletedOneshot(row, fact, activity) ? 'done' : 'running';
    case 'starting':
    case 'degraded':
      return 'degraded';
    case 'failed':
    case 'crash-looping':
      return 'failed';
    case 'scheduled':
      return 'scheduled';
    case 'stopped':
      return paused ? 'paused' : 'stopped';
    case 'missing':
      return 'missing';
    case 'observer-unknown':
      return 'unknown';
    case 'unexpected':
      return 'unexpected';
    case 'retired':
      return 'retired';
    default: {
      const exhaustive: never = row.state;
      return exhaustive;
    }
  }
}

/** Split rows into active roles and completed systemd oneshot jobs (`active/exited`). */
export function partitionCompletedOneshots(
  rows: readonly HostAppRow[],
  activity?: AppsNodeActivity,
  rowOrigins?: readonly (AppsRowOrigin | undefined)[],
): {
  readonly activeRows: readonly HostAppRow[];
  readonly activeOrigins: readonly (AppsRowOrigin | undefined)[];
  readonly completedRows: readonly HostAppRow[];
} {
  const activeRows: HostAppRow[] = [];
  const activeOrigins: Array<AppsRowOrigin | undefined> = [];
  const completedRows: HostAppRow[] = [];
  for (const [index, row] of rows.entries()) {
    const origin = rowOrigins?.[index];
    const rowActivity = origin?.isRemote ? undefined : activity;
    const fact = rowActivity?.appFacts.get(row.selector);
    if (isCompletedOneshot(row, fact, rowActivity)) {
      completedRows.push(row);
    } else {
      activeRows.push(row);
      activeOrigins.push(origin);
    }
  }
  return { activeRows, activeOrigins, completedRows };
}

/** Count every `HostAppState` exhaustively; `daemonTotal` excludes completed oneshots, timers, and retired units. */
export function summarizeAppsRowStates(
  rows: readonly HostAppRow[],
  activity?: AppsNodeActivity,
  rowOrigins?: readonly (AppsRowOrigin | undefined)[],
): AppsStateCounts {
  let runningCount = 0;
  let doneCount = 0;
  let scheduledCount = 0;
  let pausedCount = 0;
  let stoppedCount = 0;
  let degradedCount = 0;
  let failedCount = 0;
  let missingCount = 0;
  let unknownCount = 0;
  let unexpectedCount = 0;
  let retiredCount = 0;
  for (const [index, row] of rows.entries()) {
    const rowActivity = rowOrigins?.[index]?.isRemote ? undefined : activity;
    switch (classifyAppsRow(row, rowActivity)) {
      case 'running':
        runningCount += 1;
        break;
      case 'done':
        doneCount += 1;
        break;
      case 'scheduled':
        scheduledCount += 1;
        break;
      case 'paused':
        pausedCount += 1;
        break;
      case 'stopped':
        stoppedCount += 1;
        break;
      case 'degraded':
        degradedCount += 1;
        break;
      case 'failed':
        failedCount += 1;
        break;
      case 'missing':
        missingCount += 1;
        break;
      case 'unknown':
        unknownCount += 1;
        break;
      case 'unexpected':
        unexpectedCount += 1;
        break;
      case 'retired':
        retiredCount += 1;
        break;
    }
  }
  return {
    total: rows.length,
    runningCount,
    doneCount,
    scheduledCount,
    pausedCount,
    stoppedCount,
    degradedCount,
    failedCount,
    missingCount,
    unknownCount,
    unexpectedCount,
    retiredCount,
    daemonTotal: Math.max(0, rows.length - doneCount - scheduledCount - retiredCount),
  };
}
