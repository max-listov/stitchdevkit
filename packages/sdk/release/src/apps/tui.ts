import type { HostAppsSnapshot } from '../host-apps/contract.ts';
import { clipTerminalText } from '../terminal/terminal-presentation.ts';
import { visibleTerminalFeedRange } from '../terminal-core.ts';
import { describePendingControl } from './console-control.ts';
import { appsRowGroupId } from './console-group-identity.ts';
import { partitionCompletedOneshots } from './console-metrics.ts';
import {
  APPS_SPLIT_MIN_COLUMNS,
  type AppsConsoleModel,
  appsContentHeight,
  appsFooterLines,
  appsHeaderLines,
  appsSplitPrimaryWidth,
  appsUsesBorderedTable,
  filteredLocatedRows,
  selectedAppsItem,
  selectedAppsRow,
  visibleAppsItems,
} from './console-model.ts';
import { hasActiveNodeActivity, isCompletedOneshot } from './console-telemetry.ts';
import { appsRowDetails } from './presenters.ts';
import { renderPanelCard } from './tui-card.ts';
import { APPS_HELP_LINES, clipPlain, padStyled, paint, TUI_ANSI } from './tui-format.ts';
import { renderActivityStrip, renderMetricsBar, renderTopBar } from './tui-header.ts';
import { renderInspectorCard } from './tui-inspector.ts';
import { renderNodesModal } from './tui-nodes-modal.ts';
import { renderReleasesView } from './tui-releases.ts';
import {
  renderBorderedTable,
  renderCompactTable,
  rowFactOf,
  rowPauseOf,
} from './tui-table.ts';

function renderBody(
  model: AppsConsoleModel,
  capacity: number,
  width: number,
  nowMs: number,
): string[] {
  if (model.operation.status === 'confirming' || model.operation.status === 'pending') {
    const isPending = model.operation.status === 'pending';
    const copy = describePendingControl(
      model.pendingAction,
      model.frozenLabel,
      isPending,
    );
    return renderPanelCard({
      title: copy.title,
      borderTone: TUI_ANSI.boldYellow,
      width,
      height: capacity,
      lines: [
        paint(copy.headline, TUI_ANSI.boldWhite),
        '',
        paint(copy.detail, TUI_ANSI.softText),
        '',
        paint(copy.prompt, TUI_ANSI.boldYellow),
      ],
      footer: copy.footer,
    });
  }

  if (model.view === 'nodes') {
    return renderNodesModal({ model, width, height: capacity });
  }

  if (model.view === 'releases') {
    return renderReleasesView({ model, width, height: capacity, nowMs });
  }

  if (model.view === 'help') {
    return renderPanelCard({
      title: 'KEYBOARD SHORTCUTS',
      width,
      height: capacity,
      offset: model.detailOffset,
      lines: APPS_HELP_LINES.map((line) => paint(line, TUI_ANSI.softText)),
      footer: '↑↓ scroll · b / esc back',
    });
  }

  if (model.view === 'status') {
    const selectedItem = selectedAppsItem(model);
    const selected =
      selectedItem?.kind === 'row' ? selectedItem.row : selectedAppsRow(model);
    const isRemote =
      (selectedItem?.kind === 'row' && selectedItem.origin?.isRemote === true) ||
      (model.nodeMode === 'single' && model.activeNodeAlias !== 'local');
    const rowActivity = isRemote ? undefined : model.nodeActivity;
    const fact = selected ? rowFactOf(selected, rowActivity) : undefined;
    const pause = selected ? rowPauseOf(selected, rowActivity) : undefined;
    const details = appsRowDetails(selected, fact, pause, nowMs);
    return renderPanelCard({
      title: 'PROCESS DETAILS',
      width,
      height: capacity,
      offset: model.detailOffset,
      lines: details.map((line, index) =>
        index === 0 ? paint(line, TUI_ANSI.boldWhite) : paint(line, TUI_ANSI.softText),
      ),
      footer: isRemote
        ? '↑↓ scroll · remote read-only · b / esc back'
        : '↑↓ scroll · l logs · f failures · s stop · u start · r restart · b / esc back',
    });
  }

  if (model.view === 'logs' || model.view === 'failures') {
    const range = visibleTerminalFeedRange(model.feed.viewport);
    const selected = selectedAppsRow(model);
    const subtitle = `${selected ? `${selected.alias}/${selected.process} · ` : ''}${model.feed.status} · ${model.feed.capturedAt ?? 'not captured'}`;
    const feedLines = [
      ...(model.feed.message ? [paint(model.feed.message, TUI_ANSI.boldYellow)] : []),
      ...model.feed.lines
        .slice(range.start, range.end)
        .map((line) => paint(line, TUI_ANSI.softText)),
      ...(model.feed.lines.length
        ? []
        : [
            paint(
              model.feed.status === 'loading'
                ? 'Reading evidence…'
                : 'No evidence captured',
              TUI_ANSI.muted,
            ),
          ]),
    ];
    return renderPanelCard({
      title: model.view === 'logs' ? 'PROCESS LOGS' : 'FAILURE EVIDENCE',
      subtitle: paint(subtitle, TUI_ANSI.dimText),
      width,
      height: capacity,
      lines: feedLines,
      footer: '↑↓ scroll · End follow tail · R reload · b / esc back',
    });
  }

  const items = visibleAppsItems(model);
  const activePeer =
    model.nodeMode === 'single' && model.activeNodeAlias !== 'local'
      ? model.nodes.get(model.activeNodeAlias)
      : undefined;
  if (activePeer && !activePeer.snapshot) {
    const msg =
      activePeer.status === 'unreachable'
        ? `Peer "${activePeer.alias}" is unreachable: ${activePeer.detail ?? 'connection failed'}`
        : `Reading remote inventory from "${activePeer.alias}"…`;
    return renderPanelCard({
      title: `REMOTE NODE · ${activePeer.alias}`,
      width,
      height: capacity,
      lines: [
        paint(
          msg,
          activePeer.status === 'unreachable' ? TUI_ANSI.boldRed : TUI_ANSI.cyan,
        ),
      ],
      footer: 'n next node · N nodes picker · m overlay · 1 local',
    });
  }
  if (!model.snapshot && !activePeer) {
    return renderPanelCard({
      title: 'INVENTORY',
      width,
      height: capacity,
      lines: [paint('Reading node inventory…', TUI_ANSI.cyan)],
    });
  }
  if (!items.length) {
    const filteredEntries = filteredLocatedRows(model);
    const hiddenDone =
      model.showCompletedJobs || activePeer
        ? 0
        : partitionCompletedOneshots(
            filteredEntries.map((entry) => entry.row),
            model.nodeActivity,
            filteredEntries.map((entry) => entry.origin),
          ).completedRows.length;
    const emptyText = model.query
      ? `No processes match "${model.query}"`
      : hiddenDone > 0
        ? `${hiddenDone} completed init ${hiddenDone === 1 ? 'job' : 'jobs'} hidden · press o to show`
        : activePeer
          ? `No processes reported by remote node "${activePeer.alias}"`
          : 'No processes in this captured inventory';
    return renderPanelCard({
      title: activePeer ? `REMOTE NODE · ${activePeer.alias}` : 'INVENTORY',
      width,
      height: capacity,
      lines: [paint(emptyText, TUI_ANSI.muted)],
    });
  }

  const splitActive =
    model.pane.mode === 'split' &&
    model.inspectorVisible &&
    width >= APPS_SPLIT_MIN_COLUMNS;
  const tableWidth = splitActive ? appsSplitPrimaryWidth(width) : width;
  const useBorders = appsUsesBorderedTable(tableWidth, capacity);
  const tableLines = useBorders
    ? renderBorderedTable({
        model,
        items,
        width: tableWidth,
        height: capacity,
        nowMs,
        focused: !splitActive || model.pane.focus === 'primary',
      })
    : renderCompactTable({
        model,
        items,
        width: tableWidth,
        height: capacity,
        nowMs,
      });

  if (splitActive) {
    const selectedItem = selectedAppsItem(model);
    const selectedIndex = selectedItem
      ? items.findIndex((item) => item.key === selectedItem.key)
      : -1;
    const selectedRow = selectedItem?.kind === 'row' ? selectedItem.row : undefined;
    const selectedOrigin = selectedItem?.kind === 'row' ? selectedItem.origin : undefined;
    const selectedGroup = selectedItem?.kind === 'group' ? selectedItem.group : undefined;
    const rowIsRemote = selectedOrigin?.isRemote === true || Boolean(activePeer);
    const rowActivity = rowIsRemote ? undefined : model.nodeActivity;
    const domainsForInspector = rowIsRemote ? undefined : model.resolvedDomains;
    const fact = selectedRow ? rowFactOf(selectedRow, rowActivity) : undefined;
    const pause = selectedRow ? rowPauseOf(selectedRow, rowActivity) : undefined;
    const completedOneshot = selectedRow
      ? isCompletedOneshot(selectedRow, fact, rowActivity)
      : false;
    const inspectorWidth = Math.max(16, width - tableWidth - 1);
    const inspectorLines = renderInspectorCard({
      row: selectedRow,
      group: selectedGroup,
      ...(selectedOrigin ? { origin: selectedOrigin } : {}),
      ...(rowActivity ? { activity: rowActivity } : {}),
      ...(domainsForInspector ? { resolvedDomains: domainsForInspector } : {}),
      releases: model.releases,
      fact,
      pause,
      completedOneshot,
      nowMs,
      width: inspectorWidth,
      height: capacity,
      focused: model.pane.focus === 'secondary',
      offset: model.detailOffset,
      selectedPosition: selectedIndex >= 0 ? selectedIndex + 1 : 0,
      totalRows: items.length,
    });
    return Array.from({ length: capacity }, (_, index) => {
      const leftLine = padStyled(tableLines[index] ?? '', tableWidth);
      const rightLine = inspectorLines[index] ?? '';
      return `${leftLine} ${rightLine}`;
    });
  }
  return tableLines;
}

function renderStatusFooter(
  model: AppsConsoleModel,
  snapshot?: HostAppsSnapshot,
): string {
  if (model.searching) {
    return ` ${paint('/', TUI_ANSI.boldCyan)} ${paint(`${model.query}▏`, TUI_ANSI.boldWhite)} ${paint('· Enter accept · Escape cancel', TUI_ANSI.muted)}`;
  }
  if (model.message) return ` ${paint(model.message, TUI_ANSI.boldYellow)}`;
  if (model.inventoryMessage)
    return ` ${paint(model.inventoryMessage, TUI_ANSI.boldRed)}`;
  if (model.feed.viewport.unseen) {
    return ` ${paint(`${model.feed.viewport.unseen} unseen lines · End follows tail`, TUI_ANSI.boldYellow)}`;
  }
  const activePeer =
    model.nodeMode === 'single' && model.activeNodeAlias !== 'local'
      ? model.nodes.get(model.activeNodeAlias)
      : undefined;
  const activeSnapshot = activePeer ? activePeer.snapshot : snapshot;
  const adapters = activeSnapshot
    ? [...new Set(activeSnapshot.rows.map((row) => row.contract))].join(' + ')
    : '';
  const filteredEntries = filteredLocatedRows(model);
  const filtered = filteredEntries.map((entry) => entry.row);
  const { activeRows, completedRows } = activePeer
    ? { activeRows: filtered, completedRows: [] }
    : partitionCompletedOneshots(
        filtered,
        model.nodeActivity,
        filteredEntries.map((entry) => entry.origin),
      );
  const visibleRows = model.showCompletedJobs ? filtered : activeRows;
  const rowCount = visibleRows.length;
  const groupBy = model.nodeMode === 'overlay' ? 'project' : 'alias';
  const groupCount = new Set(visibleRows.map((row) => appsRowGroupId(row, groupBy))).size;
  const initMeta =
    completedRows.length > 0
      ? [
          model.showCompletedJobs
            ? `showing ${completedRows.length} init (o)`
            : `${completedRows.length} init hidden (o)`,
        ]
      : [];
  const meta = [
    model.grouped && groupCount < rowCount
      ? `${rowCount} procs · ${groupCount} apps · grouped`
      : `${rowCount} matches · ${model.grouped ? 'grouped' : 'flat'}`,
    ...initMeta,
    `${model.pane.focus} pane`,
    ...(adapters ? [adapters] : []),
    ...(activeSnapshot ? [`rev ${activeSnapshot.catalogRevision}`] : []),
    ...(model.paused ? ['paused (press p to resume)'] : []),
  ].join(' · ');
  return ` ${paint(meta, TUI_ANSI.dimText)}`;
}

function renderKeyHintFooter(model: AppsConsoleModel, width: number): string {
  const modeHint = model.grouped ? 'g flat' : 'g group';
  const hints = model.searching
    ? '/ search mode · Enter accept · Escape clear'
    : model.operation.status === 'confirming'
      ? model.frozen
        ? 'y confirm frozen target · n / esc cancel · q quit'
        : 'y confirm · n / esc cancel · q quit'
      : model.view === 'releases'
        ? '↑↓ select · Tab focus · g global/project · [/] project · 1 processes · n node · N nodes · ? help · q quit'
        : model.view === 'nodes'
          ? '↑↓ move · space toggle overlay · enter focus node · m overlay · d save default · esc close'
          : model.view === 'list'
            ? width >= 180
              ? `↑↓ move · space fold · ${modeHint} · o jobs · 2 rel · n/m/N nodes · enter details · / search · l logs · f failures · s stop · u start · r restart · d delete · i inspector · p pause · ? help · q quit`
              : width >= 150
                ? `↑↓ move · ${modeHint} · 2 rel · n/m/N nodes · enter · / · l logs · f fail · s stop · u start · r restart · d del · i insp · p pause · ? help · q quit`
                : width >= 120
                  ? `↑↓ move · ${modeHint} · 2 rel · N nodes · l logs · f fail · s stop · u start · r restart · d del · i insp · / · ? · q`
                  : '↑↓ move · enter · s stop · u start · r restart · d del · i insp · 2 rel · / · ? · q'
            : '↑↓ scroll · End follow tail · R reload · b / esc back · ? help · q quit';
  return ` ${paint(clipPlain(hints, Math.max(1, width - 1)), TUI_ANSI.muted)}`;
}

export function renderAppsTui(model: AppsConsoleModel): string {
  const width = Math.max(1, model.width);
  const height = Math.max(1, model.height);
  const activePeer =
    model.nodeMode === 'single' && model.activeNodeAlias !== 'local'
      ? model.nodes.get(model.activeNodeAlias)
      : undefined;
  const activeCapturedAt = activePeer
    ? (activePeer.snapshot?.capturedAt ?? activePeer.lastFetchedAt)
    : model.snapshot?.capturedAt;
  const capturedMs = activeCapturedAt ? Date.parse(activeCapturedAt) : Number.NaN;
  const nowMs = Number.isFinite(capturedMs) ? capturedMs : Date.now();
  const hasActivity = hasActiveNodeActivity(model.nodeActivity);
  const headerCount = appsHeaderLines(height, hasActivity);
  const footerCount = appsFooterLines(height);
  const capacity = appsContentHeight(height, hasActivity);

  const header: string[] = [renderTopBar(model, width)];
  if (headerCount >= 2) header.push(renderMetricsBar(model, width));
  if (headerCount >= 3 && model.nodeActivity) {
    header.push(renderActivityStrip(model.nodeActivity, width, nowMs));
  }

  const footerRows: string[] =
    footerCount >= 2
      ? [renderStatusFooter(model, model.snapshot), renderKeyHintFooter(model, width)]
      : [renderKeyHintFooter(model, width)];

  const content = renderBody(model, capacity, width, nowMs).slice(0, capacity);
  const paddedContent = [
    ...content,
    ...Array.from({ length: Math.max(0, capacity - content.length) }, () => ''),
  ];

  return [...header, ...paddedContent, ...footerRows]
    .slice(0, height)
    .map((line) => clipTerminalText(line, width))
    .join('\n');
}
