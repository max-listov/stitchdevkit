import type { HostAppRow, HostAppsSnapshot } from '../host-apps/contract.ts';
import type { HostAppsRestartObservation } from '../host-apps/restart-observation.ts';
import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';
import {
  createTerminalCollection,
  createTerminalFeedViewport,
  createTerminalOperationState,
  createTerminalPaneState,
  reduceTerminalCollection,
  reduceTerminalFeedViewport,
  reduceTerminalPaneState,
  type TerminalCollectionState,
  type TerminalFeedViewport,
  type TerminalOperationState,
  type TerminalPaneState,
} from '../terminal-core.ts';
import type { AppsPendingAction } from './console-control.ts';
import {
  type AppsNodeState,
  type AppsRowOrigin,
  composeLocatedAppsRows,
  type LocatedAppsRow,
} from './console-nodes.ts';
import type { AppsReleaseEntry } from './console-releases.ts';
import {
  type AppsHostMetrics,
  type AppsNodeActivity,
  hasActiveNodeActivity,
} from './console-telemetry.ts';
import { type AppsVisibleItem, buildVisibleAppsItems } from './console-tree.ts';

type AppsConsoleView =
  | 'list'
  | 'status'
  | 'logs'
  | 'failures'
  | 'help'
  | 'releases'
  | 'nodes';
export const APPS_SPLIT_MIN_COLUMNS = 100;
export const APPS_BORDERED_MIN_COLUMNS = 34;

interface AppsFeedState {
  key: string | null;
  selector?: string;
  view?: 'logs' | 'failures';
  lines: string[];
  bytes: number;
  viewport: TerminalFeedViewport;
  cursor?: string;
  status: 'idle' | 'loading' | 'ready' | 'refused' | 'stale';
  message?: string;
  capturedAt?: string;
}

export interface AppsConsoleModel {
  snapshot?: HostAppsSnapshot;
  inventory: 'loading' | 'ready' | 'stale';
  inventoryMessage?: string;
  collection: TerminalCollectionState;
  pane: TerminalPaneState;
  grouped: boolean;
  showCompletedJobs: boolean;
  collapsedGroups: Set<string>;
  inspectorVisible: boolean;
  paused: boolean;
  refreshMs: number;
  refreshCount: number;
  hostMetrics?: AppsHostMetrics;
  nodeActivity?: AppsNodeActivity;
  width: number;
  height: number;
  view: AppsConsoleView;
  query: string;
  searching: boolean;
  detailOffset: number;
  feed: AppsFeedState;
  operation: TerminalOperationState;
  pendingAction?: AppsPendingAction;
  frozen?: HostAppsRestartObservation;
  frozenLabel?: string;
  message?: string;
  nodeMode: 'single' | 'overlay';
  activeNodeAlias: string;
  nodes: Map<string, AppsNodeState>;
  peerAliases: string[];
  overlayEnabledPeers: Set<string>;
  extraNodes: string[];
  projectPeerMap: ReadonlyMap<string, readonly string[]>;
  nodesCursor: number;
  resolvedDomains: ReadonlyMap<string, readonly string[]>;
  releases: readonly AppsReleaseEntry[];
  releasesScope: 'global' | 'project';
  releasesProjectId: string | null;
  releasesCollection: TerminalCollectionState;
  releasesDetailOffset: number;
}

export function appsHeaderLines(height: number, hasActivity: boolean): number {
  if (height >= 12) return hasActivity ? 3 : 2;
  return 1;
}

export function appsFooterLines(height: number): number {
  return height >= 6 ? 2 : 1;
}

export function appsContentHeight(height: number, hasActivity = false): number {
  return Math.max(
    1,
    height - appsHeaderLines(height, hasActivity) - appsFooterLines(height),
  );
}

export function appsSplitPrimaryWidth(width: number): number {
  return Math.max(1, Math.min(width - 42, Math.max(58, Math.floor(width * 0.63))));
}

export function appsUsesBorderedTable(tableWidth: number, bodyHeight: number): boolean {
  return tableWidth >= APPS_BORDERED_MIN_COLUMNS && bodyHeight >= 5;
}

function appsListRowCapacity(
  width: number,
  height: number,
  splitActive: boolean,
  hasActivity: boolean,
): number {
  const body = appsContentHeight(height, hasActivity);
  const tableWidth =
    splitActive && width >= APPS_SPLIT_MIN_COLUMNS ? appsSplitPrimaryWidth(width) : width;
  return appsUsesBorderedTable(tableWidth, body)
    ? Math.max(1, body - 4)
    : Math.max(1, body - 1);
}

export function appsFeedCapacity(
  height: number,
  nodeActivity?: AppsNodeActivity,
): number {
  return Math.max(1, appsContentHeight(height, hasActiveNodeActivity(nodeActivity)) - 4);
}

export function emptyAppsFeed(capacity: number): AppsFeedState {
  return {
    key: null,
    lines: [],
    bytes: 0,
    viewport: createTerminalFeedViewport(0, capacity),
    status: 'idle',
  };
}

export function createAppsConsoleModel(
  width: number,
  height: number,
  refreshMs = 1_500,
): AppsConsoleModel {
  const splitActive = width >= APPS_SPLIT_MIN_COLUMNS;
  const localNode: AppsNodeState = {
    alias: 'local',
    nodeId: 'local',
    isLocal: true,
    status: 'loading',
    releaseEntries: [],
  };
  return {
    inventory: 'loading',
    collection: createTerminalCollection(
      [],
      appsListRowCapacity(width, height, splitActive, false),
    ),
    pane: createTerminalPaneState({
      totalSize: Math.max(1, width),
      primarySize: appsSplitPrimaryWidth(width),
      minPrimary: 40,
      minSecondary: 40,
      mode: splitActive ? 'split' : 'single',
    }),
    grouped: true,
    showCompletedJobs: false,
    collapsedGroups: new Set<string>(),
    inspectorVisible: true,
    paused: false,
    refreshMs,
    refreshCount: 0,
    width,
    height,
    view: 'list',
    query: '',
    searching: false,
    detailOffset: 0,
    feed: emptyAppsFeed(appsFeedCapacity(height)),
    operation: createTerminalOperationState(),
    nodeMode: 'single',
    activeNodeAlias: 'local',
    nodes: new Map([['local', localNode]]),
    peerAliases: [],
    overlayEnabledPeers: new Set<string>(),
    extraNodes: [],
    projectPeerMap: new Map(),
    nodesCursor: 0,
    resolvedDomains: new Map(),
    releases: [],
    releasesScope: 'global',
    releasesProjectId: null,
    releasesCollection: createTerminalCollection(
      [],
      Math.max(1, appsContentHeight(height, false) - 5),
    ),
    releasesDetailOffset: 0,
  };
}

/** Located rows currently visible under the active node/overlay view before search filtering. */
export function activeLocatedRows(
  model: AppsConsoleModel,
  localSnapshot = model.snapshot,
): LocatedAppsRow[] {
  return composeLocatedAppsRows({
    nodeMode: model.nodeMode,
    activeNodeAlias: model.activeNodeAlias,
    localSnapshot,
    nodes: model.nodes,
    peerAliases: model.peerAliases,
    overlayEnabledPeers: model.overlayEnabledPeers,
  });
}

/** Located rows matching the current search query under the active node/overlay view. */
export function filteredLocatedRows(
  model: AppsConsoleModel,
  localSnapshot = model.snapshot,
): LocatedAppsRow[] {
  const query = model.query.toLocaleLowerCase();
  const entries = activeLocatedRows(model, localSnapshot);
  if (!query) return entries;
  return entries.filter(({ row, origin }) =>
    `${row.alias}/${row.process} ${row.identity.projectId} ${row.selector} ${row.state} ${row.incident ?? ''} ${origin?.nodeId ?? ''} ${origin?.environment ?? ''}`
      .toLocaleLowerCase()
      .includes(query),
  );
}

export function visibleAppsItems(
  model: AppsConsoleModel,
  snapshot = model.snapshot,
): AppsVisibleItem[] {
  const entries = filteredLocatedRows(model, snapshot);
  const rowOrigins = new Map<string, AppsRowOrigin>();
  for (const entry of entries) {
    if (entry.origin) rowOrigins.set(entry.key, entry.origin);
  }
  return buildVisibleAppsItems(
    entries.map((entry) => entry.row),
    {
      grouped: model.grouped,
      groupBy: model.nodeMode === 'overlay' ? 'project' : 'alias',
      collapsedGroups: model.collapsedGroups,
      activity:
        model.nodeMode === 'single' && model.activeNodeAlias !== 'local'
          ? undefined
          : model.nodeActivity,
      expandAll: model.query.length > 0,
      showCompletedJobs: model.showCompletedJobs,
      rowKeys: entries.map((entry) => entry.key),
      ...(rowOrigins.size > 0 ? { rowOrigins } : {}),
    },
  );
}

/** Releases matching the active Releases view scope (global or selected project). */
export function visibleReleases(model: AppsConsoleModel): readonly AppsReleaseEntry[] {
  if (model.releasesScope === 'project' && model.releasesProjectId) {
    return model.releases.filter((entry) => entry.projectId === model.releasesProjectId);
  }
  return model.releases;
}

/** Sorted list of unique project IDs that have recorded release history. */
export function releaseProjectIds(model: AppsConsoleModel): string[] {
  return [...new Set(model.releases.map((entry) => entry.projectId))].sort();
}

/** Currently selected release entry in the Releases view. */
export function selectedRelease(model: AppsConsoleModel): AppsReleaseEntry | undefined {
  const list = visibleReleases(model);
  const key = model.releasesCollection.selectedKey;
  if (!key) return list[0];
  return list.find((entry) => entry.id === key) ?? list[0];
}

export function reconcileReleasesCollection(model: AppsConsoleModel): void {
  const list = visibleReleases(model);
  model.releasesCollection = reduceTerminalCollection(model.releasesCollection, {
    type: 'reconcile',
    keys: list.map((entry) => entry.id),
  });
}

export function selectedAppsItem(model: AppsConsoleModel): AppsVisibleItem | undefined {
  const key = model.collection.selectedKey;
  if (!key) return undefined;
  return visibleAppsItems(model).find((item) => item.key === key);
}

export function selectedAppsRow(model: AppsConsoleModel): HostAppRow | undefined {
  const item = selectedAppsItem(model);
  return item?.kind === 'row' ? item.row : undefined;
}

export function focusAppsKey(model: AppsConsoleModel, targetKey: string): void {
  const currentIndex = model.collection.selectedKey
    ? model.collection.keys.indexOf(model.collection.selectedKey)
    : 0;
  const targetIndex = model.collection.keys.indexOf(targetKey);
  if (targetIndex < 0) return;
  const delta = targetIndex - Math.max(currentIndex, 0);
  if (delta !== 0) {
    model.collection = reduceTerminalCollection(model.collection, {
      type: 'move',
      delta,
    });
  }
}

export function reconcileAppsCollection(
  model: AppsConsoleModel,
  snapshot = model.snapshot,
): void {
  const localRows = snapshot?.rows ?? [];
  const seen = new Set<string>();
  for (const row of localRows) {
    if (seen.has(row.selector))
      throw new Error(`Duplicate process selector in apps snapshot: ${row.selector}`);
    seen.add(row.selector);
  }
  const localNode = model.nodes.get('local');
  if (localNode && snapshot) {
    model.nodes.set('local', {
      ...localNode,
      nodeId: snapshot.node?.nodeId ?? localNode.nodeId,
      status: 'ok',
      snapshot,
      lastFetchedAt: snapshot.capturedAt,
    });
  }
  const items = visibleAppsItems(model, snapshot);
  const collection = reduceTerminalCollection(model.collection, {
    type: 'reconcile',
    keys: items.map((item) => item.key),
  });
  model.snapshot = snapshot;
  model.collection = collection;
}

export function resizeAppsConsole(
  model: AppsConsoleModel,
  width: number,
  height: number,
): void {
  model.width = Math.max(1, width);
  model.height = Math.max(1, height);
  const hasActivity = hasActiveNodeActivity(model.nodeActivity);
  const splitActive = model.inspectorVisible && model.width >= APPS_SPLIT_MIN_COLUMNS;
  model.collection = reduceTerminalCollection(model.collection, {
    type: 'resize',
    capacity: appsListRowCapacity(model.width, model.height, splitActive, hasActivity),
  });
  model.releasesCollection = reduceTerminalCollection(model.releasesCollection, {
    type: 'resize',
    capacity: Math.max(1, appsContentHeight(model.height, hasActivity) - 5),
  });
  model.feed.viewport = reduceTerminalFeedViewport(model.feed.viewport, {
    type: 'resize',
    capacity: appsFeedCapacity(model.height, model.nodeActivity),
  });
  model.pane = reduceTerminalPaneState(model.pane, {
    type: 'terminal-resize',
    totalSize: model.width,
  });
  model.pane = reduceTerminalPaneState(model.pane, {
    type: 'mode',
    mode: splitActive ? 'split' : 'single',
  });
  if (model.pane.mode === 'single')
    model.pane = reduceTerminalPaneState(model.pane, { type: 'focus', pane: 'primary' });
}

function appsEvidenceKey(model: AppsConsoleModel): string | null {
  const row = selectedAppsRow(model);
  return row && (model.view === 'logs' || model.view === 'failures')
    ? `${model.view}:${row.selector}:${row.releaseSha}:${row.binding?.releaseRoot ?? ''}`
    : null;
}

/** A source transition refuses a silent history join until the reader explicitly reloads. */
export function reconcileAppsEvidence(model: AppsConsoleModel): boolean {
  const key = appsEvidenceKey(model);
  if (key === model.feed.key) return false;
  const row = selectedAppsRow(model);
  if (
    key &&
    row &&
    model.feed.key &&
    model.feed.selector === row.selector &&
    model.feed.view === model.view
  ) {
    model.feed.key = key;
    model.feed.status = 'refused';
    model.feed.message = 'Source changed · previous evidence retained · R reload';
  } else {
    model.feed = {
      ...emptyAppsFeed(appsFeedCapacity(model.height, model.nodeActivity)),
      key,
      ...(row && key && (model.view === 'logs' || model.view === 'failures')
        ? { selector: row.selector, view: model.view }
        : {}),
    };
  }
  return true;
}

const MAX_FEED_LINES = 1_000;
const MAX_FEED_BYTES = 1_048_576;

export function appendAppsFeed(feed: AppsFeedState, input: string[]): void {
  const lines = input.map((line) => sanitizeTerminalText(line).slice(0, 32_768));
  feed.lines.push(...lines);
  feed.bytes += lines.reduce((total, line) => total + Buffer.byteLength(line), 0);
  feed.viewport = reduceTerminalFeedViewport(feed.viewport, {
    type: 'append',
    count: lines.length,
  });
  let removed = 0;
  while (feed.lines.length > MAX_FEED_LINES || feed.bytes > MAX_FEED_BYTES) {
    const line = feed.lines.shift();
    if (line === undefined) break;
    feed.bytes -= Buffer.byteLength(line);
    removed += 1;
  }
  if (removed) {
    const { viewport } = feed;
    feed.viewport = {
      ...viewport,
      total: feed.lines.length,
      start: viewport.followTail
        ? Math.max(0, feed.lines.length - viewport.capacity)
        : Math.max(0, viewport.start - removed),
      unseen: Math.min(viewport.unseen, feed.lines.length),
    };
  }
}
