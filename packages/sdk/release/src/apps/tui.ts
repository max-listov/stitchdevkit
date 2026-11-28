import packageMetadata from '../../../package.json' with { type: 'json' };
import {
  clipTerminalText,
  sanitizeTerminalText,
  terminalColors,
  terminalWidth,
} from '../terminal/terminal-presentation.ts';
import {
  visibleTerminalCollectionRange,
  visibleTerminalFeedRange,
} from '../terminal-core.ts';
import {
  APPS_SPLIT_MIN_COLUMNS,
  type AppsConsoleModel,
  appsContentHeight,
  filteredAppsRows,
  selectedAppsRow,
} from './console-model.ts';
import {
  appsRowDetails,
  appsRowTerminalFields,
  appsSnapshotSummary,
} from './presenters.ts';

const help = [
  '↑ / ↓ or j / k   select process; scroll evidence',
  'Enter / s         process details',
  'l / f             logs / failure evidence',
  '/                  search inventory',
  'Tab / ← / →        focus pane',
  'PgUp / PgDn        page inventory or evidence',
  'Home / End         first / last; follow tail',
  'r                  request exact observed restart',
  'y / n / Escape     confirm / cancel restart',
  'R                  reload evidence after a gap/refusal',
  '?                  show this help',
  'b / Escape         return to inventory',
  'q / Ctrl+C         close console',
  'apps list --json   structured automation output',
];

function pad(text: string, width: number): string {
  const clipped = clipTerminalText(text, width);
  return `${clipped}${' '.repeat(Math.max(0, width - terminalWidth(clipped)))}`;
}
function listColumns(width: number): Array<{
  field: keyof ReturnType<typeof appsRowTerminalFields>;
  label: string;
  width: number;
}> {
  const columns: Array<{
    field: keyof ReturnType<typeof appsRowTerminalFields>;
    label: string;
    width: number;
  }> =
    width < 50
      ? [
          { field: 'state', label: 'STATE', width: 8 },
          { field: 'memory', label: 'MEMORY', width: 9 },
        ]
      : width < 75
        ? [
            { field: 'state', label: 'STATE', width: 8 },
            { field: 'cpu', label: 'CPU', width: 6 },
            { field: 'memory', label: 'MEMORY', width: 8 },
            { field: 'restarts', label: '↻', width: 3 },
          ]
        : [
            { field: 'state', label: 'STATE', width: 10 },
            { field: 'cpu', label: 'CPU', width: 7 },
            { field: 'memory', label: 'MEMORY', width: 9 },
            { field: 'restarts', label: '↻', width: 4 },
            { field: 'uptime', label: 'UPTIME', width: 9 },
          ];
  return [
    {
      field: 'application',
      label: 'APP / PROCESS',
      width: Math.max(
        1,
        width -
          2 -
          columns.length -
          columns.reduce((sum, column) => sum + column.width, 0),
      ),
    },
    ...columns,
  ];
}
function body(model: AppsConsoleModel, capacity: number, width: number): string[] {
  if (model.operation.status === 'confirming' || model.operation.status === 'pending')
    return [
      `${model.operation.status === 'pending' ? 'Restart pending' : 'Restart'}: ${model.frozenLabel ?? 'observed target'}`,
      'The accepted instance and immutable binding are checked by the runtime owner.',
      model.operation.status === 'pending'
        ? 'Waiting for the runtime owner; navigation remains available.'
        : 'y confirm · n / Escape cancel',
    ];
  if (model.view === 'help') return help.slice(model.detailOffset);
  if (model.view === 'status')
    return appsRowDetails(selectedAppsRow(model)).slice(model.detailOffset);
  if (model.view === 'logs' || model.view === 'failures') {
    const range = visibleTerminalFeedRange(model.feed.viewport);
    return [
      `${model.view} · ${model.feed.status} · ${model.feed.capturedAt ?? 'not captured'}`,
      ...(model.feed.message ? [model.feed.message] : []),
      ...model.feed.lines.slice(range.start, range.end),
      ...(model.feed.lines.length
        ? []
        : [
            model.feed.status === 'loading'
              ? 'Reading evidence…'
              : 'No evidence captured',
          ]),
    ];
  }
  const rows = filteredAppsRows(model);
  if (!model.snapshot) return ['Reading node inventory…'];
  if (!rows.length)
    return [
      model.query
        ? 'No processes match this search'
        : 'No processes in this captured inventory',
    ];
  const range = visibleTerminalCollectionRange(model.collection);
  const colors = terminalColors({ color: true, interactive: true });
  const leftWidth =
    model.pane.mode === 'split' && width >= APPS_SPLIT_MIN_COLUMNS
      ? Math.min(model.pane.primarySize, width - 48)
      : width;
  const columns = listColumns(leftWidth);
  const list = [
    `${colors.muted}  ${columns.map((column) => pad(column.label, column.width)).join(' ')}${colors.reset}`,
    ...rows.slice(range.start, range.end).map((row) => {
      const fields = appsRowTerminalFields(row);
      const line = columns
        .map((column) => pad(sanitizeTerminalText(fields[column.field]), column.width))
        .join(' ');
      return row.selector === model.collection.selectedKey
        ? `${colors.bold}${colors.accent}› ${line}${colors.reset}`
        : `  ${line}`;
    }),
  ];
  if (model.pane.mode === 'split' && width >= APPS_SPLIT_MIN_COLUMNS) {
    const details = appsRowDetails(selectedAppsRow(model)).slice(model.detailOffset);
    return Array.from(
      { length: Math.min(capacity, Math.max(list.length, details.length)) },
      (_, index) => `${pad(list[index] ?? '', leftWidth)} │ ${details[index] ?? ''}`,
    );
  }
  return list;
}

export function renderAppsTui(model: AppsConsoleModel): string {
  const width = Math.max(1, model.width);
  const height = Math.max(1, model.height);
  const colors = terminalColors({ color: true, interactive: true });
  const paint = (text: string, tone: string) =>
    `${tone}${sanitizeTerminalText(text)}${colors.reset}`;
  const state =
    model.inventory === 'ready'
      ? (model.snapshot?.outcome ?? 'loading')
      : model.inventory;
  const title = `${colors.bold}${colors.accent}DEVKIT APPS${colors.reset}  ${paint(state.toUpperCase(), state === 'ok' ? colors.good : colors.warn)}  v${packageMetadata.version}`;
  const summaries = model.snapshot
    ? appsSnapshotSummary(model.snapshot)
    : ['Waiting for node authority'];
  const footer = model.searching
    ? `/ ${model.query}▏ · Enter accept · Escape cancel`
    : model.operation.status === 'confirming'
      ? 'y confirm frozen target · n / esc cancel · q quit'
      : model.view === 'list'
        ? '↑↓ move · enter details · / search · l logs · f failures · r restart · ? help · q quit'
        : '↑↓ scroll · End follow tail · R reload · b / esc back · ? help · q quit';
  const message =
    model.message ??
    model.inventoryMessage ??
    (model.feed.viewport.unseen
      ? `${model.feed.viewport.unseen} unseen lines · End follows tail`
      : `${model.collection.keys.length} matches · ${model.pane.focus} pane`);
  const header =
    height >= 12
      ? [title, ...summaries.slice(0, 3), paint('─'.repeat(width), colors.muted)]
      : height >= 6
        ? [title, summaries[0] ?? '']
        : [title];
  const footerRows =
    height >= 6
      ? [paint(message, colors.warn), paint(footer, colors.muted)]
      : [paint(footer, colors.muted)];
  const capacity = Math.max(0, height - header.length - footerRows.length);
  const content = body(model, appsContentHeight(height), width).slice(0, capacity);
  return [
    ...header,
    ...content,
    ...Array.from({ length: Math.max(0, capacity - content.length) }, () => ''),
    ...footerRows,
  ]
    .slice(0, height)
    .map((line) => clipTerminalText(line, width))
    .join('\n');
}
