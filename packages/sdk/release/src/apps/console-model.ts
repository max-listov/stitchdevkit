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

type AppsConsoleView = 'list' | 'status' | 'logs' | 'failures' | 'help';
export const APPS_SPLIT_MIN_COLUMNS = 100;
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
  width: number;
  height: number;
  view: AppsConsoleView;
  query: string;
  searching: boolean;
  detailOffset: number;
  feed: AppsFeedState;
  operation: TerminalOperationState;
  frozen?: HostAppsRestartObservation;
  frozenLabel?: string;
  message?: string;
}
export function appsContentHeight(height: number): number {
  return Math.max(1, height - (height >= 12 ? 7 : height >= 6 ? 4 : 2));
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
export function createAppsConsoleModel(width: number, height: number): AppsConsoleModel {
  return {
    inventory: 'loading',
    collection: createTerminalCollection([], Math.max(1, appsContentHeight(height) - 1)),
    pane: createTerminalPaneState({
      totalSize: Math.max(1, width),
      primarySize: Math.max(1, Math.floor(width * 0.48)),
      minPrimary: 40,
      minSecondary: 48,
      mode: width >= APPS_SPLIT_MIN_COLUMNS ? 'split' : 'single',
    }),
    width,
    height,
    view: 'list',
    query: '',
    searching: false,
    detailOffset: 0,
    feed: emptyAppsFeed(Math.max(1, appsContentHeight(height) - 2)),
    operation: createTerminalOperationState(),
  };
}
export function filteredAppsRows(model: AppsConsoleModel): HostAppRow[] {
  const query = model.query.toLocaleLowerCase();
  return (model.snapshot?.rows ?? []).filter((row) =>
    `${row.alias}/${row.process} ${row.selector} ${row.state}`
      .toLocaleLowerCase()
      .includes(query),
  );
}
export function selectedAppsRow(model: AppsConsoleModel): HostAppRow | undefined {
  return filteredAppsRows(model).find(
    (row) => row.selector === model.collection.selectedKey,
  );
}
export function reconcileAppsCollection(
  model: AppsConsoleModel,
  snapshot = model.snapshot,
): void {
  const collection = reduceTerminalCollection(model.collection, {
    type: 'reconcile',
    keys: filteredAppsRows({ ...model, snapshot }).map((row) => row.selector),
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
  model.collection = reduceTerminalCollection(model.collection, {
    type: 'resize',
    capacity: Math.max(1, appsContentHeight(model.height) - 1),
  });
  model.feed.viewport = reduceTerminalFeedViewport(model.feed.viewport, {
    type: 'resize',
    capacity: Math.max(1, appsContentHeight(model.height) - 2),
  });
  model.pane = reduceTerminalPaneState(model.pane, {
    type: 'terminal-resize',
    totalSize: model.width,
  });
  model.pane = reduceTerminalPaneState(model.pane, {
    type: 'mode',
    mode: model.width >= APPS_SPLIT_MIN_COLUMNS ? 'split' : 'single',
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
      ...emptyAppsFeed(Math.max(1, appsContentHeight(model.height) - 2)),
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
