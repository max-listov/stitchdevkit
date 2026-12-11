import packageMetadata from '../../../package.json' with { type: 'json' };
import type { HostAppRow } from '../host-apps/contract.ts';
import {
  clipTerminalText,
  formatTerminalBytes,
  sanitizeTerminalText,
  terminalWidth,
} from '../terminal/terminal-presentation.ts';
import {
  partitionCompletedOneshots,
  sumMeasuredRowMetric,
  summarizeAppsRowStates,
} from './console-metrics.ts';
import {
  type AppsConsoleModel,
  activeLocatedRows,
  visibleReleases,
} from './console-model.ts';
import type { AppsNodeActivity } from './console-telemetry.ts';
import { formatRelativeAge } from './presenters.ts';
import { formatHostMetricsStrip, paint, TUI_ANSI } from './tui-format.ts';

function formatTotalMetric(
  rows: readonly HostAppRow[],
  metric: 'cpuPercent' | 'memoryCurrentBytes',
): string {
  const { sum, measuredCount } = sumMeasuredRowMetric(rows, metric);
  if (sum === null) return paint(`— (0/${rows.length})`, TUI_ANSI.muted);
  const formatted =
    metric === 'cpuPercent' ? `${sum.toFixed(1)}%` : formatTerminalBytes(sum);
  return `${paint(formatted, TUI_ANSI.white)} ${paint(`(${measuredCount}/${rows.length})`, TUI_ANSI.muted)}`;
}

function renderNodeContextPill(model: AppsConsoleModel, width: number): string {
  const localId =
    model.snapshot?.node?.nodeId ?? model.nodes.get('local')?.nodeId ?? 'local';
  if (model.nodeMode === 'overlay') {
    const enabled = model.peerAliases.filter((alias) =>
      model.overlayEnabledPeers.has(alias),
    );
    const total = enabled.length + 1;
    const label =
      width >= 132 && enabled.length <= 3
        ? `@ ${[localId, ...enabled].join(' + ')} (overlay)`
        : `@ ${total} nodes (overlay)`;
    const dots = enabled
      .map((alias) => {
        const st = model.nodes.get(alias)?.status ?? 'loading';
        return st === 'ok'
          ? paint('●', TUI_ANSI.green)
          : st === 'unreachable'
            ? paint('✖', TUI_ANSI.boldRed)
            : paint('◌', TUI_ANSI.cyan);
      })
      .join('');
    return `  ${paint(label, TUI_ANSI.boldCyan)}${dots ? ` ${dots}` : ''}`;
  }
  if (model.activeNodeAlias !== 'local') {
    const peer = model.nodes.get(model.activeNodeAlias);
    const peerLabel = peer?.snapshot?.node?.nodeId ?? model.activeNodeAlias;
    return `  ${paint(`@ ${peerLabel}`, TUI_ANSI.boldMagenta)}`;
  }
  return model.snapshot?.node?.nodeId
    ? `  ${paint(`@ ${model.snapshot.node.nodeId}`, TUI_ANSI.boldWhite)}`
    : '';
}

/** Render the top bar with brand badge, view tabs, node switcher pill, status, and live clock. */
export function renderTopBar(model: AppsConsoleModel, width: number): string {
  const activePeer =
    model.nodeMode === 'single' && model.activeNodeAlias !== 'local'
      ? model.nodes.get(model.activeNodeAlias)
      : undefined;
  const state = activePeer
    ? activePeer.status === 'ok'
      ? (activePeer.snapshot?.outcome ?? 'ok')
      : activePeer.status === 'unreachable'
        ? 'offline'
        : 'loading'
    : model.inventory === 'ready'
      ? (model.snapshot?.outcome ?? 'loading')
      : model.inventory;
  const stateBadge =
    state === 'ok'
      ? paint('● OK', TUI_ANSI.boldGreen)
      : state === 'degraded'
        ? paint('◐ DEGRADED', TUI_ANSI.boldYellow)
        : state === 'stale' || state === 'offline'
          ? paint(state === 'offline' ? '✖ OFFLINE' : '✖ STALE', TUI_ANSI.boldRed)
          : paint('◌ LOADING', TUI_ANSI.cyan);
  const tabs =
    width >= 104
      ? model.view === 'releases'
        ? `  ${paint('1 Processes', TUI_ANSI.muted)}  ${paint('[2 Releases]', TUI_ANSI.boldCyan)}`
        : `  ${paint('[1 Processes]', TUI_ANSI.boldCyan)}  ${paint('2 Releases', TUI_ANSI.muted)}`
      : '';
  const nodeLabel = renderNodeContextPill(model, width);
  const left = `${paint(' DEVKIT APPS ', TUI_ANSI.badgeBg)}${tabs}${nodeLabel}  ${stateBadge}  ${paint(`v${packageMetadata.version}`, TUI_ANSI.muted)}`;

  const seconds = (model.refreshMs / 1_000).toFixed(1);
  const capturedAt = activePeer
    ? (activePeer.snapshot?.capturedAt ?? activePeer.lastFetchedAt)
    : model.snapshot?.capturedAt;
  const clock = capturedAt ? `${capturedAt.slice(11, 19)}Z` : '';
  const pulse = model.refreshCount % 2 === 0 ? '●' : '◉';
  const right = model.paused
    ? paint('❚❚ PAUSED', TUI_ANSI.boldYellow)
    : `${paint(pulse, TUI_ANSI.green)} ${paint('LIVE', TUI_ANSI.boldGreen)} ${paint(`${seconds}s${clock ? ` · ${clock}` : ''}`, TUI_ANSI.muted)}`;

  const leftWidth = terminalWidth(left);
  const rightWidth = terminalWidth(right);
  const gap = width - leftWidth - rightWidth;
  if (gap >= 2) return `${left}${' '.repeat(gap)}${right}`;
  return clipTerminalText(left, width);
}

/** Render the aggregate metrics strip for Processes or Releases view plus local host metrics. */
export function renderMetricsBar(model: AppsConsoleModel, width: number): string {
  if (model.view === 'releases') {
    const list = visibleReleases(model);
    const verified = list.filter((entry) => entry.status === 'verified').length;
    const failed = list.filter((entry) => entry.status === 'failed').length;
    const running = list.filter((entry) => entry.status === 'running').length;
    const projects = new Set(list.map((entry) => entry.projectId)).size;
    const parts = [
      paint(`${list.length} releases`, TUI_ANSI.softText),
      paint(`${verified} verified`, verified > 0 ? TUI_ANSI.green : TUI_ANSI.muted),
      ...(running > 0 ? [paint(`${running} running`, TUI_ANSI.boldYellow)] : []),
      ...(failed > 0 ? [paint(`${failed} failed`, TUI_ANSI.boldRed)] : []),
      paint(`${projects} projects`, TUI_ANSI.dimText),
    ].join(paint(' · ', TUI_ANSI.muted));
    return clipTerminalText(` ${parts}`, width);
  }
  const located = activeLocatedRows(model);
  const scopeRows = located.map((entry) => entry.row);
  const scopeOrigins = located.map((entry) => entry.origin);
  if (!model.snapshot && scopeRows.length === 0) {
    return paint(' Waiting for node authority…', TUI_ANSI.muted);
  }
  const activity =
    model.nodeMode === 'single' && model.activeNodeAlias !== 'local'
      ? undefined
      : model.nodeActivity;
  const { activeRows, activeOrigins, completedRows } = partitionCompletedOneshots(
    scopeRows,
    activity,
    scopeOrigins,
  );
  const rows = model.showCompletedJobs ? scopeRows : activeRows;
  const origins = model.showCompletedJobs ? scopeOrigins : activeOrigins;
  const hiddenDone = model.showCompletedJobs ? 0 : completedRows.length;
  const states = summarizeAppsRowStates(rows, activity, origins);
  const counts = [
    paint(`${states.total} procs`, TUI_ANSI.softText),
    paint(
      `${states.runningCount} running`,
      states.runningCount > 0 ? TUI_ANSI.green : TUI_ANSI.muted,
    ),
    ...(states.doneCount > 0 ? [paint(`${states.doneCount} done`, TUI_ANSI.cyan)] : []),
    ...(states.pausedCount > 0
      ? [paint(`${states.pausedCount} paused`, TUI_ANSI.yellow)]
      : []),
    ...(states.stoppedCount > 0
      ? [paint(`${states.stoppedCount} stopped`, TUI_ANSI.dimText)]
      : []),
    ...(states.scheduledCount > 0
      ? [paint(`${states.scheduledCount} sched`, TUI_ANSI.cyan)]
      : []),
    ...(states.degradedCount > 0
      ? [paint(`${states.degradedCount} degraded`, TUI_ANSI.yellow)]
      : []),
    ...(states.failedCount > 0
      ? [paint(`${states.failedCount} failed`, TUI_ANSI.boldRed)]
      : []),
    ...(states.missingCount > 0
      ? [paint(`${states.missingCount} missing`, TUI_ANSI.boldRed)]
      : []),
    ...(states.unknownCount > 0
      ? [paint(`${states.unknownCount} unknown`, TUI_ANSI.yellow)]
      : []),
    ...(states.unexpectedCount > 0
      ? [paint(`${states.unexpectedCount} unexpected`, TUI_ANSI.boldRed)]
      : []),
    ...(states.retiredCount > 0
      ? [paint(`${states.retiredCount} retired`, TUI_ANSI.muted)]
      : []),
    ...(hiddenDone > 0 ? [paint(`${hiddenDone} init hidden`, TUI_ANSI.muted)] : []),
  ].join(paint(' · ', TUI_ANSI.muted));

  const totals = `${paint('CPU', TUI_ANSI.muted)} ${formatTotalMetric(rows, 'cpuPercent')}  ${paint('MEM', TUI_ANSI.muted)} ${formatTotalMetric(rows, 'memoryCurrentBytes')}`;
  const left = ` ${counts}   ${totals}`;
  const remaining = width - terminalWidth(left) - 3;
  const hostStrip =
    remaining >= 12 ? formatHostMetricsStrip(model.hostMetrics, remaining) : '';
  if (!hostStrip) return clipTerminalText(left, width);
  const gap = Math.max(2, width - terminalWidth(left) - terminalWidth(hostStrip) - 1);
  return clipTerminalText(`${left}${' '.repeat(gap)}${hostStrip} `, width);
}

/** Render the live operational activity strip (`▸ NOW`) when runs/deploys/pauses are active. */
export function renderActivityStrip(
  activity: AppsNodeActivity,
  width: number,
  nowMs: number,
): string {
  const parts: string[] = [];
  for (const run of activity.activeRuns.slice(0, 2)) {
    const age = formatRelativeAge(run.startedAt, nowMs).replace(/ ago$/, '');
    const mem =
      run.memoryBytes !== null ? ` · ${formatTerminalBytes(run.memoryBytes)}` : '';
    parts.push(
      `${paint('run:', TUI_ANSI.muted)} ${paint(run.label, TUI_ANSI.boldYellow)} ${paint(`(${age}${mem})`, TUI_ANSI.softText)}`,
    );
  }
  if (activity.queuedRuns.length > 0) {
    const names = activity.queuedRuns
      .slice(0, 2)
      .map((run) => sanitizeTerminalText(run.label))
      .join(', ');
    const more =
      activity.queuedRuns.length > 2 ? ` +${activity.queuedRuns.length - 2}` : '';
    parts.push(
      `${paint(`+${activity.queuedRuns.length} queued`, TUI_ANSI.cyan)} ${paint(`(${names}${more})`, TUI_ANSI.dimText)}`,
    );
  }
  for (const publication of activity.activePublications.slice(0, 1)) {
    const age = publication.updatedAt
      ? ` · ${formatRelativeAge(publication.updatedAt, nowMs)}`
      : '';
    parts.push(
      `${paint('deploying:', TUI_ANSI.boldCyan)} ${paint(publication.projectId, TUI_ANSI.white)} ${paint(`(${publication.status}${age})`, TUI_ANSI.dimText)}`,
    );
  }
  if (activity.pausedUnits.size > 0) {
    const reasons = [...new Set([...activity.pausedUnits.values()].map((p) => p.reason))];
    parts.push(
      `${paint(`${activity.pausedUnits.size} paused`, TUI_ANSI.yellow)} ${paint(`(${reasons.join(', ')})`, TUI_ANSI.dimText)}`,
    );
  }
  const line = ` ${paint('▸ NOW', TUI_ANSI.boldYellow)}  ${parts.join(paint(' · ', TUI_ANSI.muted))}`;
  return clipTerminalText(line, width);
}
