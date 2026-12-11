import { clipTerminalText, terminalWidth } from '../terminal/terminal-presentation.ts';
import { visibleTerminalCollectionRange } from '../terminal-core.ts';
import {
  APPS_SPLIT_MIN_COLUMNS,
  type AppsConsoleModel,
  appsSplitPrimaryWidth,
  selectedRelease,
  visibleReleases,
} from './console-model.ts';
import {
  type AppsReleaseEntry,
  computeReleaseDurationTrend,
} from './console-releases.ts';
import { formatRelativeAge } from './presenters.ts';
import { renderPanelCard } from './tui-card.ts';
import {
  boxBottom,
  boxMid,
  boxRow,
  boxTop,
  formatDurationPrecise,
  formatStyledCell,
  padStyled,
  paint,
  TUI_ANSI,
} from './tui-format.ts';
import {
  buildReleaseStageLines,
  formatMiniDurationBar,
  formatVersionTransition,
  releaseStatusBadge,
} from './tui-releases-stages.ts';

interface ReleaseColumn {
  readonly key: 'date' | 'project' | 'target' | 'version' | 'status' | 'duration';
  readonly label: string;
  readonly width: number;
  readonly align: 'left' | 'right';
}

function renderTrendStrip(
  model: AppsConsoleModel,
  releases: readonly AppsReleaseEntry[],
  width: number,
): string {
  const trend = computeReleaseDurationTrend(releases);
  let left: string;
  if (trend.comparison) {
    const { label, recentAvgMs, priorAvgMs, deltaPercent, direction } = trend.comparison;
    const tone =
      direction === 'slower'
        ? deltaPercent >= 35
          ? TUI_ANSI.boldRed
          : TUI_ANSI.boldYellow
        : direction === 'faster'
          ? TUI_ANSI.boldGreen
          : TUI_ANSI.softText;
    const deltaLabel =
      direction === 'slower'
        ? `▲ +${deltaPercent}% slower`
        : direction === 'faster'
          ? `▼ ${deltaPercent}% faster`
          : `≈ ${deltaPercent >= 0 ? `+${deltaPercent}` : deltaPercent}% steady`;
    left = ` ${paint(`Trend (${label}):`, TUI_ANSI.muted)} ${paint(trend.sparkline, TUI_ANSI.cyan)}  ${paint('avg', TUI_ANSI.muted)} ${paint(formatDurationPrecise(recentAvgMs), TUI_ANSI.white)} ${paint('vs', TUI_ANSI.muted)} ${paint(formatDurationPrecise(priorAvgMs), TUI_ANSI.softText)}  ${paint(deltaLabel, tone)}  ${paint(`· min ${formatDurationPrecise(trend.minMs)} · max ${formatDurationPrecise(trend.maxMs)}`, TUI_ANSI.muted)}`;
  } else if (trend.sampleCount >= 2) {
    left = ` ${paint(`Trend (${trend.sampleCount} verified):`, TUI_ANSI.muted)} ${paint(trend.sparkline, TUI_ANSI.cyan)}  ${paint(`avg ${formatDurationPrecise(trend.avgMs)} · min ${formatDurationPrecise(trend.minMs)} · max ${formatDurationPrecise(trend.maxMs)}`, TUI_ANSI.softText)}`;
  } else {
    left = ` ${paint('Trend:', TUI_ANSI.muted)} ${paint('not enough history for trend', TUI_ANSI.dimText)}`;
  }

  const scopeLabel =
    model.releasesScope === 'project' && model.releasesProjectId
      ? `Project: ${model.releasesProjectId}`
      : 'Global · all projects';
  const right = `${paint(`[${scopeLabel}]`, TUI_ANSI.boldCyan)} ${paint('g scope · [/] project', TUI_ANSI.muted)}`;

  const gap = width - terminalWidth(left) - terminalWidth(right) - 1;
  if (gap >= 2) return clipTerminalText(`${left}${' '.repeat(gap)}${right} `, width);
  return clipTerminalText(`${right}  ${left}`, width);
}

function releaseTableColumns(tableWidth: number): ReleaseColumn[] {
  const trailing: ReleaseColumn[] =
    tableWidth < 68
      ? [
          { key: 'version', label: 'VERSION', width: 14, align: 'left' },
          { key: 'status', label: 'STATUS', width: 6, align: 'left' },
          { key: 'duration', label: 'DURATION', width: 8, align: 'right' },
        ]
      : [
          {
            key: 'target',
            label: 'ENV/NODE',
            width: tableWidth < 92 ? 12 : 14,
            align: 'left',
          },
          {
            key: 'version',
            label: 'VERSION',
            width: tableWidth < 92 ? 16 : 20,
            align: 'left',
          },
          { key: 'status', label: 'STATUS', width: 6, align: 'left' },
          {
            key: 'duration',
            label: 'DURATION',
            width: tableWidth < 92 ? 8 : 15,
            align: 'right',
          },
        ];
  const dateWidth = 8;
  const overhead = (trailing.length + 2) * 3 + 1;
  const fixed = dateWidth + trailing.reduce((sum, col) => sum + col.width, 0);
  return [
    { key: 'date', label: 'DATE', width: dateWidth, align: 'right' },
    {
      key: 'project',
      label: 'PROJECT',
      width: Math.max(8, tableWidth - overhead - fixed),
      align: 'left',
    },
    ...trailing,
  ];
}

function renderReleaseCell(
  column: ReleaseColumn,
  entry: AppsReleaseEntry,
  options: {
    readonly selected: boolean;
    readonly bg: string;
    readonly nowMs: number;
    readonly maxDurationMs: number;
  },
): string {
  const { selected, bg, nowMs, maxDurationMs } = options;
  switch (column.key) {
    case 'date':
      return formatStyledCell(formatRelativeAge(entry.startedAt, nowMs), column.width, {
        align: 'right',
        fg: selected ? TUI_ANSI.white : TUI_ANSI.dimText,
        bg,
      });
    case 'project':
      return formatStyledCell(
        `${selected ? '› ' : '  '}${entry.projectId}`,
        column.width,
        {
          align: 'left',
          fg: selected ? TUI_ANSI.boldCyan : TUI_ANSI.softText,
          bg,
        },
      );
    case 'target': {
      const envShort =
        entry.environment === 'production'
          ? 'prod'
          : entry.environment === 'development'
            ? 'dev'
            : entry.environment;
      const fg =
        envShort === 'prod'
          ? TUI_ANSI.green
          : envShort === 'npm'
            ? TUI_ANSI.magenta
            : TUI_ANSI.cyan;
      return formatStyledCell(`${envShort}@${entry.nodeId}`, column.width, {
        align: 'left',
        fg,
        bg,
      });
    }
    case 'version':
      return formatStyledCell(formatVersionTransition(entry), column.width, {
        align: 'left',
        fg: selected ? TUI_ANSI.boldWhite : TUI_ANSI.white,
        bg,
      });
    case 'status': {
      const badge = releaseStatusBadge(entry.status);
      return formatStyledCell(badge.text, column.width, {
        align: 'left',
        fg: badge.tone,
        bg,
      });
    }
    default: {
      const durText = formatDurationPrecise(entry.durationMs);
      if (column.width >= 14 && entry.durationMs !== null && maxDurationMs > 0) {
        const bar = formatMiniDurationBar(entry.durationMs, maxDurationMs, 5);
        return formatStyledCell(`${durText} ${bar}`, column.width, {
          align: 'right',
          fg:
            entry.durationMs >= maxDurationMs * 0.8 ? TUI_ANSI.yellow : TUI_ANSI.softText,
          bg,
        });
      }
      return formatStyledCell(durText, column.width, {
        align: 'right',
        fg: entry.durationMs === null ? TUI_ANSI.muted : TUI_ANSI.softText,
        bg,
      });
    }
  }
}

function renderReleaseTable(input: {
  readonly model: AppsConsoleModel;
  readonly releases: readonly AppsReleaseEntry[];
  readonly width: number;
  readonly height: number;
  readonly nowMs: number;
  readonly focused: boolean;
}): string[] {
  const { model, releases, width, height, nowMs, focused } = input;
  const borderTone = focused ? TUI_ANSI.borderFocus : TUI_ANSI.border;
  const columns = releaseTableColumns(width);
  const widths = columns.map((column) => column.width);
  const dataCapacity = Math.max(1, height - 4);
  const range = visibleTerminalCollectionRange(model.releasesCollection);
  const visible = releases.slice(range.start, range.start + dataCapacity);
  const maxDurationMs = Math.max(0, ...releases.map((entry) => entry.durationMs ?? 0));
  const selectedKey = model.releasesCollection.selectedKey ?? releases[0]?.id ?? null;

  const headerCells = columns.map((column) =>
    formatStyledCell(column.label, column.width, {
      align: column.align,
      fg: TUI_ANSI.boldCyan,
    }),
  );

  const renderedRows = visible.map((entry) => {
    const selected = entry.id === selectedKey;
    const bg = selected ? TUI_ANSI.selectedBg : '';
    const cells = columns.map((column) =>
      renderReleaseCell(column, entry, { selected, bg, nowMs, maxDurationMs }),
    );
    return boxRow(cells, borderTone, bg);
  });

  const emptyCells = widths.map((w) => ' '.repeat(w));
  const fillers = Array.from(
    { length: Math.max(0, dataCapacity - renderedRows.length) },
    () => boxRow(emptyCells, borderTone),
  );
  const footer =
    releases.length > dataCapacity
      ? `${range.start + 1}–${Math.min(releases.length, range.start + visible.length)} of ${releases.length} · ↑↓ scroll`
      : `${releases.length} releases`;

  return [
    boxTop(widths, borderTone),
    boxRow(headerCells, borderTone),
    boxMid(widths, borderTone),
    ...renderedRows,
    ...fillers,
    boxBottom(widths, borderTone, footer),
  ];
}

/** Render the dedicated `2 Releases` management and timing analytics view. */
export function renderReleasesView(input: {
  readonly model: AppsConsoleModel;
  readonly width: number;
  readonly height: number;
  readonly nowMs: number;
}): string[] {
  const { model, width, height, nowMs } = input;
  const releases = visibleReleases(model);
  if (height < 6) {
    return [renderTrendStrip(model, releases, width)];
  }
  const trendLine = renderTrendStrip(model, releases, width);
  const bodyHeight = Math.max(1, height - 1);

  if (releases.length === 0) {
    const emptyMessage =
      model.releasesScope === 'project' && model.releasesProjectId
        ? `No recorded releases for "${model.releasesProjectId}" · press g for Global view`
        : 'No recorded releases observed yet (polling local & peer journals…)';
    return [
      trendLine,
      ...renderPanelCard({
        title: 'RELEASES',
        width,
        height: bodyHeight,
        lines: [paint(emptyMessage, TUI_ANSI.muted)],
        footer: 'g global/project · [/] cycle project · 1 / esc back',
      }),
    ];
  }

  const splitActive =
    model.pane.mode === 'split' &&
    model.inspectorVisible &&
    width >= APPS_SPLIT_MIN_COLUMNS;
  const tableWidth = splitActive ? appsSplitPrimaryWidth(width) : width;
  const tableLines = renderReleaseTable({
    model,
    releases,
    width: tableWidth,
    height: bodyHeight,
    nowMs,
    focused: !splitActive || model.pane.focus === 'primary',
  });

  if (!splitActive) return [trendLine, ...tableLines];

  const chosen = selectedRelease(model);
  const inspectorWidth = Math.max(16, width - tableWidth - 1);
  const innerWidth = Math.max(1, inspectorWidth - 4);
  const badge = chosen ? releaseStatusBadge(chosen.status) : null;
  const subtitle = chosen
    ? `${paint(chosen.projectId, TUI_ANSI.boldWhite)}  ${badge ? paint(badge.text, badge.tone) : ''}`
    : undefined;
  const stageLines = chosen
    ? buildReleaseStageLines({ release: chosen, nowMs, innerWidth })
    : [paint('No release selected', TUI_ANSI.muted)];
  const inspectorLines = renderPanelCard({
    title: model.pane.focus === 'secondary' ? 'STAGES (ACTIVE)' : 'STAGES',
    ...(subtitle ? { subtitle } : {}),
    lines: stageLines,
    width: inspectorWidth,
    height: bodyHeight,
    offset: model.releasesDetailOffset,
    borderTone: model.pane.focus === 'secondary' ? TUI_ANSI.borderFocus : TUI_ANSI.border,
    footer: 'Tab focus · ↑↓ scroll · g scope',
  });

  const combined = Array.from({ length: bodyHeight }, (_, index) => {
    const leftLine = padStyled(tableLines[index] ?? '', tableWidth);
    const rightLine = inspectorLines[index] ?? '';
    return `${leftLine} ${rightLine}`;
  });
  return [trendLine, ...combined];
}
