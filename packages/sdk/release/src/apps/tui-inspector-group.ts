import type { HostAppRow } from '../host-apps/contract.ts';
import {
  formatTerminalBytes,
  formatTerminalDuration,
  sanitizeTerminalText,
} from '../terminal/terminal-presentation.ts';
import { collectGroupDomains } from './console-domains.ts';
import { appsGroupChildLabel, appsGroupChildLabels } from './console-group-identity.ts';
import { measuredRowMetric } from './console-metrics.ts';
import { type AppsReleaseEntry, findLatestProjectRelease } from './console-releases.ts';
import { type AppsNodeActivity, isCompletedOneshot } from './console-telemetry.ts';
import type { AppsGroupSummary } from './console-tree.ts';
import { formatRelativeAge } from './presenters.ts';
import { formatDomainsLines, formatReleaseTransitionSummary } from './tui-card.ts';
import {
  clipPlain,
  formatStyledCell,
  formatUsageBar,
  formatUtcCompact,
  kvLine,
  paint,
  stateBadgeParts,
  TUI_ANSI,
} from './tui-format.ts';

/** Build the inspector body lines for a multi-role application group summary. */
export function buildGroupInspectorRows(input: {
  readonly group: AppsGroupSummary;
  readonly activity?: AppsNodeActivity;
  readonly resolvedDomains?: ReadonlyMap<string, readonly string[]>;
  readonly releases?: readonly AppsReleaseEntry[];
  readonly nowMs: number;
  readonly innerWidth: number;
}): string[] {
  const { group, activity, resolvedDomains, releases, nowMs, innerWidth } = input;
  const lines: string[] = [];
  const isAdHocOnly =
    group.rows.length > 0 && group.rows.every((row) => row.management === 'ad-hoc');
  const childLabels = appsGroupChildLabels(group.rows, group.alias);
  const labelOf = (row: HostAppRow) =>
    childLabels.get(row.selector) ?? appsGroupChildLabel(row, group.alias);

  const breakdown = [
    `${group.rows.length} ${isAdHocOnly ? 'procs' : 'roles'}`,
    ...(group.runningCount > 0 ? [`${group.runningCount} live`] : []),
    ...(group.doneCount > 0 ? [`${group.doneCount} done`] : []),
    ...(group.scheduledCount > 0 ? [`${group.scheduledCount} sched`] : []),
    ...(group.degradedCount > 0 ? [`${group.degradedCount} degraded`] : []),
    ...(group.pausedCount > 0 ? [`${group.pausedCount} paused`] : []),
    ...(group.failedCount > 0 ? [`${group.failedCount} failed`] : []),
    ...(group.missingCount > 0 ? [`${group.missingCount} missing`] : []),
    ...(group.unknownCount > 0 ? [`${group.unknownCount} unknown`] : []),
    ...(group.unexpectedCount > 0 ? [`${group.unexpectedCount} unexpected`] : []),
    ...(group.stoppedCount > 0 ? [`${group.stoppedCount} stopped`] : []),
    ...(group.retiredCount > 0 ? [`${group.retiredCount} retired`] : []),
  ].join(' · ');
  lines.push(kvLine('Group', paint(breakdown, TUI_ANSI.softText)));
  const incidentRoles = group.rows.filter(
    (row) =>
      row.incident !== null ||
      row.state === 'failed' ||
      row.state === 'crash-looping' ||
      row.state === 'degraded',
  );
  if (incidentRoles.length > 0) {
    const summary = incidentRoles
      .map((row) =>
        row.incident
          ? `${sanitizeTerminalText(labelOf(row))}: ${sanitizeTerminalText(row.incident)}`
          : `${sanitizeTerminalText(labelOf(row))}: ${row.state}`,
      )
      .join(', ');
    const tone = group.failedCount > 0 ? TUI_ANSI.boldRed : TUI_ANSI.boldYellow;
    lines.push(
      kvLine('Incident', paint(clipPlain(summary, Math.max(8, innerWidth - 11)), tone)),
    );
    lines.push(
      `${' '.repeat(11)}${paint(clipPlain('f fail · l logs · s clear', Math.max(8, innerWidth - 11)), TUI_ANSI.muted)}`,
    );
  }
  if (group.nodeIds && group.nodeIds.length > 0) {
    const envPart =
      group.environments && group.environments.length > 0
        ? `${group.environments.join(', ')} @ `
        : '';
    lines.push(
      kvLine('Nodes', paint(`${envPart}${group.nodeIds.join(', ')}`, TUI_ANSI.cyan)),
    );
  }
  const primaryEnv = group.environments?.includes('production')
    ? 'production'
    : (group.rows[0]?.identity.environment ?? 'development');
  const latestRelease =
    releases && releases.length > 0
      ? findLatestProjectRelease(releases, group.projectId, primaryEnv)
      : null;
  if (latestRelease && latestRelease.matchKind === 'exact') {
    lines.push(
      kvLine(
        'Release',
        paint(
          formatReleaseTransitionSummary(latestRelease.entry, nowMs),
          TUI_ANSI.boldCyan,
        ),
      ),
    );
  } else {
    lines.push(
      kvLine(
        'Release',
        paint(
          group.release === 'dev' ? 'dev-stand' : group.release,
          group.release === '—' ? TUI_ANSI.muted : TUI_ANSI.cyan,
        ),
      ),
    );
    if (latestRelease) {
      const envLabel =
        latestRelease.entry.environment === 'production' ? 'Prod rel' : 'Last rel';
      lines.push(
        kvLine(
          envLabel,
          paint(
            formatReleaseTransitionSummary(latestRelease.entry, nowMs),
            TUI_ANSI.cyan,
          ),
        ),
      );
    }
  }
  const domains = collectGroupDomains(
    group.rows,
    activity,
    resolvedDomains,
    group.rowOrigins,
  );
  if (domains.length > 0) {
    const domainLines = formatDomainsLines(domains, innerWidth - 11);
    for (const [idx, line] of domainLines.entries()) {
      lines.push(
        idx === 0
          ? kvLine('Domains', paint(line, TUI_ANSI.cyan))
          : `${' '.repeat(11)}${paint(line, TUI_ANSI.cyan)}`,
      );
    }
  }
  if (group.latestUpdatedAt) {
    const narrow = innerWidth < 46;
    lines.push(
      kvLine(
        'Updated',
        `${paint(formatRelativeAge(group.latestUpdatedAt, nowMs), TUI_ANSI.softText)} ${paint(narrow ? `· ${formatUtcCompact(group.latestUpdatedAt, true)}` : `(${formatUtcCompact(group.latestUpdatedAt, false)})`, TUI_ANSI.muted)}`,
      ),
    );
  }

  lines.push('');

  const totalRoles = group.rows.length;
  const cpuPrefix = group.cpuMeasuredCount < totalRoles ? '≥' : '';
  const cpuText =
    group.cpuSum === null
      ? paint(`— (0/${totalRoles} measured)`, TUI_ANSI.muted)
      : `${paint(`${cpuPrefix}${group.cpuSum.toFixed(1)}%`, group.cpuSum >= 100 ? TUI_ANSI.boldYellow : TUI_ANSI.white)} ${paint(`(${group.cpuMeasuredCount}/${totalRoles} measured)`, TUI_ANSI.muted)}`;
  lines.push(kvLine('CPU total', cpuText));

  const allBoundedMeasured =
    totalRoles > 0 && group.memoryBoundedMeasuredCount === totalRoles;
  const bar =
    allBoundedMeasured && group.memorySum !== null && group.memoryLimitSum !== null
      ? formatUsageBar(group.memorySum, group.memoryLimitSum, innerWidth >= 48 ? 10 : 8)
      : null;
  if (bar && group.memorySum !== null && group.memoryLimitSum !== null) {
    lines.push(
      kvLine(
        'Memory',
        `${paint(formatTerminalBytes(group.memorySum), TUI_ANSI.white)} ${paint('/', TUI_ANSI.muted)} ${paint(formatTerminalBytes(group.memoryLimitSum), TUI_ANSI.dimText)}  ${bar}`,
      ),
    );
  } else {
    if (group.memorySum !== null) {
      const memPrefix = group.memoryMeasuredCount < totalRoles ? '≥' : '';
      lines.push(
        kvLine(
          'Memory',
          `${paint(`${memPrefix}${formatTerminalBytes(group.memorySum)}`, TUI_ANSI.white)} ${paint(`(${group.memoryMeasuredCount}/${totalRoles} measured)`, TUI_ANSI.muted)}`,
        ),
      );
    } else {
      lines.push(kvLine('Memory', paint(`— (0/${totalRoles} measured)`, TUI_ANSI.muted)));
    }
    if (group.memoryLimitSum !== null && group.memoryLimitMeasuredCount > 0) {
      const limitPrefix = group.memoryLimitMeasuredCount < totalRoles ? '≥' : '';
      lines.push(
        kvLine(
          'Limit',
          `${paint(`${limitPrefix}${formatTerminalBytes(group.memoryLimitSum)}`, TUI_ANSI.softText)} ${paint(`(${group.memoryLimitMeasuredCount}/${totalRoles} bounded)`, TUI_ANSI.muted)}`,
        ),
      );
    }
  }

  const restartsText =
    group.restartsSum === null
      ? paint(`— (0/${totalRoles} measured)`, TUI_ANSI.muted)
      : group.restartsMeasuredCount < totalRoles
        ? `${paint(`≥${group.restartsSum}`, group.restartsSum > 0 ? TUI_ANSI.boldYellow : TUI_ANSI.softText)} ${paint(`(${group.restartsMeasuredCount}/${totalRoles} measured)`, TUI_ANSI.muted)}`
        : paint(
            String(group.restartsSum),
            group.restartsSum > 0 ? TUI_ANSI.boldYellow : TUI_ANSI.softText,
          );
  lines.push(kvLine('Restarts', restartsText));

  const uptimeText =
    group.uptimeMs === null
      ? paint('—', TUI_ANSI.muted)
      : `${paint(formatTerminalDuration(group.uptimeMs), TUI_ANSI.softText)} ${paint('(longest live daemon)', TUI_ANSI.muted)}`;
  lines.push(kvLine('Uptime', uptimeText));

  if (group.hiddenCompletedRows.length > 0) {
    const names = group.hiddenCompletedRows
      .map((row) => sanitizeTerminalText(appsGroupChildLabel(row, group.alias)))
      .join(', ');
    lines.push(
      kvLine(
        'Init jobs',
        `${paint(`${group.hiddenCompletedRows.length} done`, TUI_ANSI.cyan)} ${paint('· press o to show', TUI_ANSI.muted)}`,
      ),
    );
    lines.push(
      `${' '.repeat(11)}${paint('✓', TUI_ANSI.cyan)} ${paint(clipPlain(names, Math.max(8, innerWidth - 13)), TUI_ANSI.dimText)}`,
    );
  }

  lines.push('');
  lines.push(paint(isAdHocOnly ? 'PROCESSES' : 'ROLES', TUI_ANSI.boldCyan));

  const cpuWidth = 7;
  const memWidth = 9;
  const showCpu = innerWidth >= 34;
  const nameWidth = Math.max(8, innerWidth - 3 - memWidth - (showCpu ? cpuWidth + 2 : 1));

  for (const [index, row] of group.rows.entries()) {
    const rowIsRemote = group.rowOrigins?.[index]?.isRemote === true;
    const rowActivity = rowIsRemote ? undefined : activity;
    const fact = rowActivity?.appFacts.get(row.selector);
    const pause = row.unit ? rowActivity?.pausedUnits.get(row.unit) : undefined;
    const completed = isCompletedOneshot(row, fact, rowActivity);
    const badge = stateBadgeParts(row.state, pause, true, completed);
    const dot = badge.glyph;
    const roleName = clipPlain(sanitizeTerminalText(labelOf(row)), nameWidth);
    const nameCell = formatStyledCell(roleName, nameWidth, {
      align: 'left',
      fg: completed ? TUI_ANSI.dimText : TUI_ANSI.softText,
    });
    const showRoleIncident =
      row.incident !== null &&
      (row.state === 'failed' ||
        row.state === 'crash-looping' ||
        row.state === 'degraded');
    if (showRoleIncident && row.incident) {
      const incidentSlotWidth = showCpu ? cpuWidth + 1 + memWidth : memWidth;
      const incidentText = clipPlain(
        sanitizeTerminalText(row.incident),
        incidentSlotWidth,
      );
      const incidentCell = formatStyledCell(incidentText, incidentSlotWidth, {
        align: 'right',
        fg: row.state === 'degraded' ? TUI_ANSI.yellow : TUI_ANSI.red,
      });
      lines.push(` ${paint(dot, badge.tone)} ${nameCell} ${incidentCell}`);
      continue;
    }
    const rowCpu = measuredRowMetric(row, 'cpuPercent');
    const cpuVal = rowCpu === null ? '—' : `${rowCpu.toFixed(1)}%`;
    const cpuCell = formatStyledCell(cpuVal, cpuWidth, {
      align: 'right',
      fg: rowCpu === null ? TUI_ANSI.muted : TUI_ANSI.dimText,
    });
    const rowMem = measuredRowMetric(row, 'memoryCurrentBytes');
    const memCell = formatStyledCell(formatTerminalBytes(rowMem), memWidth, {
      align: 'right',
      fg: rowMem === null ? TUI_ANSI.muted : TUI_ANSI.softText,
    });
    lines.push(
      showCpu
        ? ` ${paint(dot, badge.tone)} ${nameCell} ${cpuCell} ${memCell}`
        : ` ${paint(dot, badge.tone)} ${nameCell} ${memCell}`,
    );
  }

  return lines;
}
