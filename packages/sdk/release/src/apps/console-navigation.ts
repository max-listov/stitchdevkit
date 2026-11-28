import { observeHostAppsRestart } from '../host-apps/restart-observation.ts';
import {
  reduceTerminalCollection,
  reduceTerminalFeedViewport,
  reduceTerminalOperationState,
  reduceTerminalPaneState,
} from '../terminal-core.ts';
import {
  type AppsConsoleModel,
  appsContentHeight,
  emptyAppsFeed,
  reconcileAppsCollection,
  selectedAppsRow,
} from './console-model.ts';
import { appsApplicationLabel } from './presenters.ts';
import type { AppsTerminalKey } from './terminal-keys.ts';

export function navigateAppsConsole(
  model: AppsConsoleModel,
  key: AppsTerminalKey,
): 'quit' | 'confirm' | 'reload' | 'render' {
  if (key.type === 'key' && key.name === 'interrupt') return 'quit';
  if (model.searching) {
    if (key.type === 'key' && key.name === 'escape') {
      model.searching = false;
      model.query = '';
    } else if (key.type === 'key' && key.name === 'enter') model.searching = false;
    else if (key.type === 'key' && key.name === 'backspace')
      model.query = [...model.query].slice(0, -1).join('');
    else if (key.type === 'text' || key.type === 'paste')
      model.query = `${model.query}${key.text}`.slice(0, 256);
    reconcileAppsCollection(model);
    return 'render';
  }
  if (key.type === 'paste') return 'render';
  const text = key.type === 'text' ? key.text : '';
  const name = key.type === 'key' ? key.name : '';
  if (text === 'q') return 'quit';
  if (model.operation.status === 'confirming') {
    if (text === 'y') return 'confirm';
    if (text === 'n' || name === 'escape') {
      model.operation = reduceTerminalOperationState(model.operation, { type: 'cancel' });
      delete model.frozen;
      delete model.frozenLabel;
    }
    return 'render';
  }
  if (name === 'escape' || text === 'b') {
    model.view = 'list';
    return 'render';
  }
  if (text === '?') {
    model.view = 'help';
    return 'render';
  }
  if (text === '/') {
    model.view = 'list';
    model.searching = true;
    return 'render';
  }
  if (text === 'R') {
    model.feed = emptyAppsFeed(appsContentHeight(model.height));
    return 'reload';
  }
  if (text === 'r' && model.operation.status !== 'pending') {
    const row = selectedAppsRow(model);
    const frozen =
      model.snapshot && row ? observeHostAppsRestart(model.snapshot, row) : null;
    if (!frozen) {
      model.message =
        'Restart unavailable: the owner did not capture a process instance.';
      return 'render';
    }
    model.frozen = frozen;
    model.frozenLabel = row ? appsApplicationLabel(row) : frozen.selector;
    model.operation = reduceTerminalOperationState(model.operation, {
      type: 'request',
      operationId: frozen.selector,
    });
    return 'render';
  }
  if (name === 'tab' || name === 'left' || name === 'right') {
    model.pane = reduceTerminalPaneState(
      model.pane,
      name === 'tab'
        ? { type: 'toggle-focus' }
        : { type: 'focus', pane: name === 'left' ? 'primary' : 'secondary' },
    );
    return 'render';
  }
  if (name === 'enter' || text === 's') model.view = 'status';
  if (text === 'l') model.view = 'logs';
  if (text === 'f') model.view = 'failures';
  const delta =
    name === 'down' || text === 'j' ? 1 : name === 'up' || text === 'k' ? -1 : 0;
  const page = name === 'page-down' ? 1 : name === 'page-up' ? -1 : 0;
  if (model.view === 'logs' || model.view === 'failures') {
    if (delta)
      model.feed.viewport = reduceTerminalFeedViewport(model.feed.viewport, {
        type: 'scroll',
        lines: delta,
      });
    if (page)
      model.feed.viewport = reduceTerminalFeedViewport(model.feed.viewport, {
        type: 'page',
        pages: page,
      });
    if (name === 'home' || name === 'end')
      model.feed.viewport = reduceTerminalFeedViewport(model.feed.viewport, {
        type: name,
      });
  } else if (
    model.view === 'status' ||
    model.view === 'help' ||
    (model.view === 'list' &&
      model.pane.mode === 'split' &&
      model.pane.focus === 'secondary')
  ) {
    model.detailOffset = Math.max(
      0,
      Math.min(12, model.detailOffset + delta + page * appsContentHeight(model.height)),
    );
    if (name === 'home') model.detailOffset = 0;
    if (name === 'end') model.detailOffset = 12;
  } else if (model.view === 'list') {
    if (delta || page)
      model.collection = reduceTerminalCollection(model.collection, {
        type: 'move',
        delta: delta || page * model.collection.capacity,
      });
    if (name === 'home' || name === 'end')
      model.collection = reduceTerminalCollection(model.collection, {
        type: 'move',
        delta:
          name === 'home' ? -model.collection.keys.length : model.collection.keys.length,
      });
  }
  return 'render';
}
