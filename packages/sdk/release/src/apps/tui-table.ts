import type { HostAppRow } from '../host-apps/contract.ts';
import {
  clipTerminalText,
  formatTerminalDuration,
  sanitizeTerminalText,
  terminalWidth,
} from '../terminal/terminal-presentation.ts';
import { visibleTerminalCollectionRange } from '../terminal-core.ts';
import type { AppsConsoleModel } from './console-model.ts';
import type { AppsRowOrigin } from './console-nodes.ts';
import {
  type AppsNodeActivity,
  type AppsPauseFact,
  type AppsRowNodeFact,
  isCompletedOneshot,
} from './console-telemetry.ts';
import {
  type AppsGroupSummary,
  type AppsVisibleItem,
  formatGroupCpuCell,
  formatGroupMemoryCell,
  formatGroupRestartsCell,
} from './console-tree.ts';
import { appsRowTerminalFields, formatRelativeAge } from './presenters.ts';
import {
  boxBottom,
  boxMid,
  boxRow,
  boxTop,
  cpuCellTone,
  formatAppCell,
  formatGroupHeaderCell,
  formatStyledCell,
  formatTreeChildCell,
  groupStateBadgeParts,
  memoryCellTone,
  restartsCellTone,
  stateBadgeParts,
  TUI_ANSI,
} from './tui-format.ts';

type TableField = keyof ReturnType<typeof appsRowTerminalFields>;

interface TableColumnSpec {
  readonly field: TableField;
  readonly label: string;
  readonly width: number;
  readonly align: 'left' | 'right';
}

export function rowPauseOf(
  row: HostAppRow,
  activity: AppsNodeActivity | undefined,
): AppsPauseFact | undefined {
  return row.unit ? activity?.pausedUnits.get(row.unit) : undefined;
}

export function rowFactOf(
  row: HostAppRow,
  activity: AppsNodeActivity | undefined,
): AppsRowNodeFact | undefined {
  return activity?.appFacts.get(row.selector);
}

function borderedColumns(tableWidth: number): TableColumnSpec[] {
  const trailing: TableColumnSpec[] =
    tableWidth < 54
      ? [
          { field: 'state', label: 'STATE', width: 9, align: 'left' },
          { field: 'memory', label: 'MEMORY', width: 7, align: 'right' },
        ]
      : tableWidth < 78
        ? [
            { field: 'state', label: 'STATE', width: 10, align: 'left' },
            { field: 'cpu', label: 'CPU', width: 7, align: 'right' },
            { field: 'memory', label: 'MEMORY', width: 9, align: 'right' },
            { field: 'restarts', label: '↺', width: 3, align: 'right' },
          ]
        : tableWidth < 90
          ? [
              { field: 'state', label: 'STATE', width: 10, align: 'left' },
              { field: 'cpu', label: 'CPU', width: 7, align: 'right' },
              { field: 'memory', label: 'MEMORY', width: 9, align: 'right' },
              { field: 'restarts', label: '↺', width: 3, align: 'right' },
              { field: 'uptime', label: 'UPTIME', width: 7, align: 'right' },
            ]
          : tableWidth < 112
            ? [
                { field: 'state', label: 'STATE', width: 10, align: 'left' },
                { field: 'pid', label: 'PID', width: 7, align: 'right' },
                { field: 'cpu', label: 'CPU', width: 7, align: 'right' },
                { field: 'memory', label: 'MEMORY', width: 9, align: 'right' },
                { field: 'restarts', label: '↺', width: 3, align: 'right' },
                { field: 'uptime', label: 'UPTIME', width: 7, align: 'right' },
              ]
            : tableWidth < 126
              ? [
                  { field: 'state', label: 'STATE', width: 10, align: 'left' },
                  { field: 'pid', label: 'PID', width: 7, align: 'right' },
                  { field: 'cpu', label: 'CPU', width: 7, align: 'right' },
                  { field: 'memory', label: 'MEMORY', width: 9, align: 'right' },
                  { field: 'restarts', label: '↺', width: 3, align: 'right' },
                  { field: 'uptime', label: 'UPTIME', width: 7, align: 'right' },
                  { field: 'release', label: 'RELEASE', width: 10, align: 'left' },
                ]
              : [
                  { field: 'state', label: 'STATE', width: 10, align: 'left' },
                  { field: 'pid', label: 'PID', width: 7, align: 'right' },
                  { field: 'cpu', label: 'CPU', width: 7, align: 'right' },
                  { field: 'memory', label: 'MEMORY', width: 9, align: 'right' },
                  { field: 'restarts', label: '↺', width: 3, align: 'right' },
                  { field: 'uptime', label: 'UPTIME', width: 7, align: 'right' },
                  { field: 'release', label: 'RELEASE', width: 10, align: 'left' },
                  { field: 'updated', label: 'UPDATED', width: 8, align: 'right' },
                ];
  const columnCount = trailing.length + 1;
  const overhead = columnCount * 3 + 1;
  const fixedWidth = trailing.reduce((sum, column) => sum + column.width, 0);
  return [
    {
      field: 'application',
      label: 'APP / PROCESS',
      width: Math.max(4, tableWidth - overhead - fixedWidth),
      align: 'left',
    },
    ...trailing,
  ];
}

function compactColumns(width: number): TableColumnSpec[] {
  const trailing: TableColumnSpec[] =
    width < 22
      ? [{ field: 'state', label: 'STATE', width: 6, align: 'left' }]
      : [
          { field: 'state', label: 'STATE', width: 8, align: 'left' },
          { field: 'memory', label: 'MEMORY', width: 7, align: 'right' },
        ];
  const fixedWidth = trailing.reduce((sum, column) => sum + column.width, 0);
  return [
    {
      field: 'application',
      label: 'APP / PROCESS',
      width: Math.max(4, width - trailing.length - fixedWidth),
      align: 'left',
    },
    ...trailing,
  ];
}

function renderGroupCell(
  column: TableColumnSpec,
  group: AppsGroupSummary,
  options: { readonly selected: boolean; readonly bg: string; readonly nowMs: number },
): string {
  const { selected, bg, nowMs } = options;
  switch (column.field) {
    case 'application':
      return formatGroupHeaderCell(group, column.width, selected, bg);
    case 'state': {
      const badge = groupStateBadgeParts(group, true);
      return formatStyledCell(badge.text, column.width, {
        align: 'left',
        fg: badge.tone,
        bg,
      });
    }
    case 'pid': {
      const count = group.rows.length;
      const isAdHocOnly =
        count > 0 && group.rows.every((row) => row.management === 'ad-hoc');
      const label = isAdHocOnly
        ? count < 10
          ? `${count} procs`
          : `${count} prc`
        : count < 10
          ? `${count} roles`
          : `${count} rls`;
      return formatStyledCell(label, column.width, {
        align: 'right',
        fg: TUI_ANSI.muted,
        bg,
      });
    }
    case 'cpu': {
      const text = formatGroupCpuCell(group);
      const fg =
        group.cpuSum === null
          ? TUI_ANSI.muted
          : group.cpuSum >= 100
            ? TUI_ANSI.boldYellow
            : TUI_ANSI.boldWhite;
      return formatStyledCell(text, column.width, { align: 'right', fg, bg });
    }
    case 'memory': {
      const text = formatGroupMemoryCell(group);
      return formatStyledCell(text, column.width, {
        align: 'right',
        fg: group.memorySum === null ? TUI_ANSI.muted : TUI_ANSI.boldWhite,
        bg,
      });
    }
    case 'restarts': {
      const text = formatGroupRestartsCell(group);
      const fg =
        group.restartsSum !== null && group.restartsSum > 0
          ? TUI_ANSI.boldYellow
          : TUI_ANSI.muted;
      return formatStyledCell(text, column.width, { align: 'right', fg, bg });
    }
    case 'uptime':
      return formatStyledCell(formatTerminalDuration(group.uptimeMs), column.width, {
        align: 'right',
        fg: group.uptimeMs === null ? TUI_ANSI.muted : TUI_ANSI.dimText,
        bg,
      });
    case 'release':
      return formatStyledCell(group.release, column.width, {
        align: 'left',
        fg:
          group.release === '—'
            ? TUI_ANSI.muted
            : group.release === 'dev' ||
                group.release === 'ad-hoc' ||
                group.release === 'local'
              ? TUI_ANSI.cyan
              : TUI_ANSI.softText,
        bg,
      });
    case 'updated': {
      const text = formatRelativeAge(group.latestUpdatedAt, nowMs);
      return formatStyledCell(text, column.width, {
        align: 'right',
        fg: text === '—' ? TUI_ANSI.muted : TUI_ANSI.dimText,
        bg,
      });
    }
  }
}

function formatOverlayRowCell(
  baseCell: string,
  origin: AppsRowOrigin,
  width: number,
  bg: string,
): string {
  const envShort =
    origin.environment === 'production'
      ? 'prod'
      : origin.environment === 'development'
        ? 'dev'
        : origin.environment;
  const tagText = `${envShort}·${sanitizeTerminalText(origin.nodeId)}`;
  const tagWidth = terminalWidth(tagText);
  if (width < tagWidth + 8) return baseCell;
  const tagTone = envShort === 'prod' ? TUI_ANSI.green : TUI_ANSI.cyan;
  const trimmedBase = clipTerminalText(baseCell, Math.max(4, width - tagWidth - 1));
  const usedWidth = terminalWidth(trimmedBase);
  const gap = Math.max(1, width - usedWidth - tagWidth);
  return `${trimmedBase}${bg}${' '.repeat(gap)}${tagTone}${tagText}${TUI_ANSI.reset}`;
}

function renderRowCell(
  column: TableColumnSpec,
  row: HostAppRow,
  branch: 'mid' | 'last' | null,
  fields: ReturnType<typeof appsRowTerminalFields>,
  options: {
    readonly selected: boolean;
    readonly bg: string;
    readonly childLabel?: string;
    readonly pause?: AppsPauseFact;
    readonly completedOneshot: boolean;
    readonly origin?: AppsRowOrigin;
    readonly showOverlayOrigin: boolean;
  },
): string {
  const { selected, bg, childLabel, pause, completedOneshot, origin, showOverlayOrigin } =
    options;
  switch (column.field) {
    case 'application': {
      const base = branch
        ? formatTreeChildCell(row, branch, column.width, selected, bg, childLabel)
        : formatAppCell(row, column.width, selected, bg);
      return showOverlayOrigin && origin
        ? formatOverlayRowCell(base, origin, column.width, bg)
        : base;
    }
    case 'state': {
      const badge = stateBadgeParts(row.state, pause, true, completedOneshot);
      return formatStyledCell(badge.text, column.width, {
        align: 'left',
        fg: badge.tone,
        bg,
      });
    }
    case 'pid':
      return formatStyledCell(fields.pid, column.width, {
        align: 'right',
        fg: row.pid === null ? TUI_ANSI.muted : TUI_ANSI.dimText,
        bg,
      });
    case 'cpu':
      return formatStyledCell(fields.cpu, column.width, {
        align: 'right',
        fg: cpuCellTone(row),
        bg,
      });
    case 'memory':
      return formatStyledCell(fields.memory, column.width, {
        align: 'right',
        fg: memoryCellTone(row),
        bg,
      });
    case 'restarts':
      return formatStyledCell(fields.restarts, column.width, {
        align: 'right',
        fg: restartsCellTone(row),
        bg,
      });
    case 'uptime':
      return formatStyledCell(fields.uptime, column.width, {
        align: 'right',
        fg: row.uptimeMs === null || completedOneshot ? TUI_ANSI.muted : TUI_ANSI.dimText,
        bg,
      });
    case 'release':
      return formatStyledCell(fields.release, column.width, {
        align: 'left',
        fg:
          fields.release === '—'
            ? TUI_ANSI.muted
            : fields.release === 'dev' ||
                fields.release === 'ad-hoc' ||
                fields.release === 'local'
              ? TUI_ANSI.cyan
              : TUI_ANSI.softText,
        bg,
      });
    case 'updated':
      return formatStyledCell(fields.updated, column.width, {
        align: 'right',
        fg: fields.updated === '—' ? TUI_ANSI.muted : TUI_ANSI.dimText,
        bg,
      });
  }
}

function renderItemCells(
  columns: readonly TableColumnSpec[],
  item: AppsVisibleItem,
  model: AppsConsoleModel,
  nowMs: number,
): { readonly cells: string[]; readonly bg: string } {
  const selected = item.key === model.collection.selectedKey;
  const bg = selected ? TUI_ANSI.selectedBg : '';
  if (item.kind === 'group') {
    return {
      bg,
      cells: columns.map((column) =>
        renderGroupCell(column, item.group, { selected, bg, nowMs }),
      ),
    };
  }
  const isRemote = item.origin?.isRemote === true;
  const activity = isRemote ? undefined : model.nodeActivity;
  const fact = rowFactOf(item.row, activity);
  const pause = rowPauseOf(item.row, activity);
  const completedOneshot = isCompletedOneshot(item.row, fact, activity);
  const fields = appsRowTerminalFields(item.row, fact, nowMs);
  return {
    bg,
    cells: columns.map((column) =>
      renderRowCell(column, item.row, item.branch, fields, {
        selected,
        bg,
        ...(item.childLabel !== undefined ? { childLabel: item.childLabel } : {}),
        pause,
        completedOneshot,
        ...(item.origin ? { origin: item.origin } : {}),
        showOverlayOrigin: model.nodeMode === 'overlay',
      }),
    ),
  };
}

/** Render the main live-updating Unicode bordered process table (grouped tree or flat). */
export function renderBorderedTable(input: {
  readonly model: AppsConsoleModel;
  readonly items: readonly AppsVisibleItem[];
  readonly width: number;
  readonly height: number;
  readonly nowMs: number;
  readonly focused: boolean;
}): string[] {
  const { model, items, width, height, nowMs, focused } = input;
  const borderTone = focused ? TUI_ANSI.borderFocus : TUI_ANSI.border;
  const columns = borderedColumns(width);
  const widths = columns.map((column) => column.width);
  const range = visibleTerminalCollectionRange(model.collection);
  const dataCapacity = Math.max(1, height - 4);
  const visibleItems = items.slice(range.start, range.start + dataCapacity);

  const headerCells = columns.map((column) =>
    formatStyledCell(column.label, column.width, {
      align: column.align,
      fg: TUI_ANSI.boldCyan,
    }),
  );

  const renderedRows = visibleItems.map((item) => {
    const { cells, bg } = renderItemCells(columns, item, model, nowMs);
    return boxRow(cells, borderTone, bg);
  });

  const emptyCells = widths.map((w) => ' '.repeat(w));
  const fillerCount = Math.max(0, dataCapacity - renderedRows.length);
  const fillerRows = Array.from({ length: fillerCount }, () =>
    boxRow(emptyCells, borderTone),
  );

  const footerLabel =
    items.length > dataCapacity
      ? `${range.start + 1}–${Math.min(items.length, range.start + visibleItems.length)} of ${items.length} · ↑↓ scroll`
      : model.query
        ? `filter: "${model.query}" (${items.length})`
        : undefined;

  return [
    boxTop(widths, borderTone),
    boxRow(headerCells, borderTone),
    boxMid(widths, borderTone),
    ...renderedRows,
    ...fillerRows,
    boxBottom(widths, borderTone, footerLabel),
  ];
}

/** Compact borderless fallback for narrow or very short viewports. */
export function renderCompactTable(input: {
  readonly model: AppsConsoleModel;
  readonly items: readonly AppsVisibleItem[];
  readonly width: number;
  readonly height: number;
  readonly nowMs: number;
}): string[] {
  const { model, items, width, height, nowMs } = input;
  const columns = compactColumns(width);
  const range = visibleTerminalCollectionRange(model.collection);
  const dataCapacity = Math.max(1, height - 1);
  const header = columns
    .map((column) =>
      formatStyledCell(column.label, column.width, {
        align: column.align,
        fg: TUI_ANSI.boldCyan,
      }),
    )
    .join(' ');
  const bodyRows = items.slice(range.start, range.start + dataCapacity).map((item) => {
    const { cells, bg } = renderItemCells(columns, item, model, nowMs);
    return cells.join(bg ? `${bg} ${TUI_ANSI.reset}` : ' ');
  });
  return [header, ...bodyRows];
}
