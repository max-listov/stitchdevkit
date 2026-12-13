import type { AppsControlAction } from '../apps-control/contract.ts';
import {
  reduceTerminalCollection,
  reduceTerminalFeedViewport,
  reduceTerminalOperationState,
  reduceTerminalPaneState,
} from '../terminal-core.ts';
import { planAppsControlAction } from './console-control.ts';
import {
  type AppsConsoleModel,
  appsContentHeight,
  appsFeedCapacity,
  appsSplitPrimaryWidth,
  emptyAppsFeed,
  focusAppsKey,
  reconcileAppsCollection,
  reconcileReleasesCollection,
  selectedAppsItem,
  selectedAppsRow,
} from './console-model.ts';
import { hasActiveNodeActivity, isCompletedOneshot } from './console-telemetry.ts';
import { appsGroupKey } from './console-tree.ts';
import {
  type AppsNavigationAction,
  cycleActiveNodeView,
  navigateNodesModal,
  navigateReleasesView,
  toggleOverlayView,
} from './console-view-navigation.ts';
import { appsRowDetails } from './presenters.ts';
import type { AppsTerminalKey } from './terminal-keys.ts';
import { APPS_HELP_LINES } from './tui-format.ts';
import { buildInspectorRows } from './tui-inspector.ts';
import { buildGroupInspectorRows } from './tui-inspector-group.ts';
import { orderedPickerNodeAliases } from './tui-nodes-modal.ts';

function toggleGroupFold(model: AppsConsoleModel, alias: string): void {
  if (model.query.length > 0) return;
  if (model.collapsedGroups.has(alias)) model.collapsedGroups.delete(alias);
  else model.collapsedGroups.add(alias);
  reconcileAppsCollection(model);
  focusAppsKey(model, appsGroupKey(alias));
  model.detailOffset = 0;
}

function detailScrollBounds(model: AppsConsoleModel): {
  readonly maxOffset: number;
  readonly pageSize: number;
} {
  const hasActivity = hasActiveNodeActivity(model.nodeActivity);
  const capacity = appsContentHeight(model.height, hasActivity);
  const capturedMs = model.snapshot?.capturedAt
    ? Date.parse(model.snapshot.capturedAt)
    : Number.NaN;
  const nowMs = Number.isFinite(capturedMs) ? capturedMs : Date.now();

  if (model.view === 'help') {
    const bodyHeight =
      model.width < 16 || capacity < 4
        ? Math.max(0, capacity)
        : Math.max(0, capacity - 2);
    return {
      maxOffset: Math.max(0, APPS_HELP_LINES.length - bodyHeight),
      pageSize: Math.max(1, bodyHeight),
    };
  }
  if (model.view === 'status') {
    const bodyHeight =
      model.width < 16 || capacity < 4
        ? Math.max(0, capacity)
        : Math.max(0, capacity - 2);
    const currentItem = selectedAppsItem(model);
    const selected =
      currentItem?.kind === 'row' ? currentItem.row : selectedAppsRow(model);
    const isRemote =
      (currentItem?.kind === 'row' && currentItem.origin?.isRemote === true) ||
      (model.nodeMode === 'single' && model.activeNodeAlias !== 'local');
    const activity = isRemote ? undefined : model.nodeActivity;
    const fact = selected ? activity?.appFacts.get(selected.selector) : undefined;
    const pause = selected?.unit ? activity?.pausedUnits.get(selected.unit) : undefined;
    const totalLines = appsRowDetails(selected, fact, pause, nowMs).length;
    return {
      maxOffset: Math.max(0, totalLines - bodyHeight),
      pageSize: Math.max(1, bodyHeight),
    };
  }
  const bodyHeight = Math.max(0, capacity - 4);
  const tableWidth = appsSplitPrimaryWidth(model.width);
  const inspectorWidth = Math.max(16, model.width - tableWidth - 1);
  const innerWidth = Math.max(1, inspectorWidth - 4);
  const selectedItem = selectedAppsItem(model);
  if (selectedItem?.kind === 'group') {
    const isSingleRemote =
      model.nodeMode === 'single' && model.activeNodeAlias !== 'local';
    const totalLines = buildGroupInspectorRows({
      group: selectedItem.group,
      ...(isSingleRemote ? {} : { activity: model.nodeActivity }),
      ...(isSingleRemote ? {} : { resolvedDomains: model.resolvedDomains }),
      releases: model.releases,
      nowMs,
      innerWidth,
    }).length;
    return {
      maxOffset: Math.max(0, totalLines - bodyHeight),
      pageSize: Math.max(1, bodyHeight),
    };
  }
  if (selectedItem?.kind === 'row') {
    const row = selectedItem.row;
    const isRemote =
      selectedItem.origin?.isRemote === true ||
      (model.nodeMode === 'single' && model.activeNodeAlias !== 'local');
    const activity = isRemote ? undefined : model.nodeActivity;
    const fact = activity?.appFacts.get(row.selector);
    const pause = row.unit ? activity?.pausedUnits.get(row.unit) : undefined;
    const totalLines = buildInspectorRows({
      row,
      fact,
      pause,
      ...(selectedItem.origin ? { origin: selectedItem.origin } : {}),
      ...(isRemote ? {} : { resolvedDomains: model.resolvedDomains }),
      releases: model.releases,
      completedOneshot: isCompletedOneshot(row, fact, activity),
      nowMs,
      innerWidth,
    }).length;
    return {
      maxOffset: Math.max(0, totalLines - bodyHeight),
      pageSize: Math.max(1, bodyHeight),
    };
  }
  return { maxOffset: 0, pageSize: Math.max(1, bodyHeight) };
}

export function navigateAppsConsole(
  model: AppsConsoleModel,
  key: AppsTerminalKey,
): AppsNavigationAction {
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
      delete model.pendingAction;
      delete model.frozen;
      delete model.frozenLabel;
    }
    return 'render';
  }
  if (model.view === 'nodes') {
    return navigateNodesModal(model, text, name);
  }
  if (text === '?') {
    model.view = 'help';
    model.detailOffset = 0;
    return 'render';
  }
  if (text === 'n') {
    cycleActiveNodeView(model);
    return 'node-changed';
  }
  if (text === 'm') {
    toggleOverlayView(model);
    return 'node-changed';
  }
  if (text === 'N') {
    const aliases = orderedPickerNodeAliases(model);
    const idx = aliases.indexOf(model.activeNodeAlias);
    model.nodesCursor = Math.max(idx, 0);
    model.view = 'nodes';
    return 'node-changed';
  }
  if (text === '1') {
    model.view = 'list';
    model.detailOffset = 0;
    delete model.message;
    return 'render';
  }
  if (text === '2') {
    model.view = 'releases';
    model.releasesDetailOffset = 0;
    delete model.message;
    reconcileReleasesCollection(model);
    return 'releases-opened';
  }
  if (model.view === 'releases') {
    return navigateReleasesView(model, text, name);
  }
  if (name === 'escape' || text === 'b') {
    model.view = 'list';
    model.detailOffset = 0;
    delete model.message;
    return 'render';
  }
  if (text === '/') {
    model.view = 'list';
    model.searching = true;
    return 'render';
  }
  if (text === 'R') {
    if (model.view === 'logs' || model.view === 'failures') {
      model.feed = emptyAppsFeed(appsFeedCapacity(model.height, model.nodeActivity));
      return 'reload';
    }
    const current = selectedAppsItem(model);
    const projectId =
      current?.kind === 'group'
        ? current.group.projectId
        : current?.kind === 'row'
          ? current.row.identity.projectId
          : null;
    model.releasesScope = projectId ? 'project' : 'global';
    model.releasesProjectId = projectId;
    model.releasesDetailOffset = 0;
    model.view = 'releases';
    delete model.message;
    reconcileReleasesCollection(model);
    return 'releases-opened';
  }
  if (text === 'p') {
    model.paused = !model.paused;
    delete model.message;
    return 'pause-toggle';
  }
  if (text === 'i' && model.view === 'list') {
    model.inspectorVisible = !model.inspectorVisible;
    return 'render';
  }
  if (text === 'o' && model.view === 'list') {
    model.showCompletedJobs = !model.showCompletedJobs;
    delete model.message;
    reconcileAppsCollection(model);
    model.detailOffset = 0;
    return 'render';
  }
  if (text === 'g' && model.view === 'list') {
    const current = selectedAppsItem(model);
    model.grouped = !model.grouped;
    delete model.message;
    reconcileAppsCollection(model);
    if (!model.grouped && current?.kind === 'group') {
      const firstKey = current.group.rowKeys[0];
      if (firstKey) focusAppsKey(model, firstKey);
    }
    model.detailOffset = 0;
    return 'render';
  }
  if (text === ' ' && model.view === 'list' && model.grouped) {
    if (model.query.length > 0) return 'render';
    const current = selectedAppsItem(model);
    if (current?.kind === 'group') {
      toggleGroupFold(model, current.group.alias);
      return 'render';
    }
    if (current?.kind === 'row' && current.parentAlias) {
      model.collapsedGroups.add(current.parentAlias);
      reconcileAppsCollection(model);
      focusAppsKey(model, appsGroupKey(current.parentAlias));
      model.detailOffset = 0;
      return 'render';
    }
    return 'render';
  }
  const isRemoveTrigger = model.view === 'list' && (text === 'd' || name === 'delete');
  if (
    (isRemoveTrigger ||
      ((text === 's' || text === 'u' || text === 'r') &&
        (model.view === 'list' || model.view === 'status'))) &&
    model.operation.status !== 'pending'
  ) {
    const action: AppsControlAction = isRemoveTrigger
      ? 'remove'
      : text === 's'
        ? 'stop'
        : text === 'u'
          ? 'start'
          : 'restart';
    const planned = planAppsControlAction(model, action);
    if (planned.kind === 'refused') {
      model.message = planned.message;
      return 'render';
    }
    model.pendingAction = planned.pending;
    if (planned.pending.execution.kind === 'operator-restart') {
      model.frozen = planned.pending.execution.frozen;
      model.frozenLabel = planned.pending.label;
    } else {
      delete model.frozen;
      delete model.frozenLabel;
    }
    model.operation = reduceTerminalOperationState(model.operation, {
      type: 'request',
      operationId: `${planned.pending.action}:${planned.pending.label}`,
    });
    delete model.message;
    return 'render';
  }
  if (name === 'tab') {
    model.pane = reduceTerminalPaneState(model.pane, { type: 'toggle-focus' });
    return 'render';
  }
  if (name === 'left' || name === 'right') {
    if (model.view === 'list' && model.grouped && model.pane.focus === 'primary') {
      const current = selectedAppsItem(model);
      if (current?.kind === 'group' && model.query.length === 0) {
        if (name === 'left' && !current.group.collapsed) {
          toggleGroupFold(model, current.group.alias);
          return 'render';
        }
        if (name === 'right' && current.group.collapsed) {
          toggleGroupFold(model, current.group.alias);
          return 'render';
        }
      } else if (name === 'left' && current?.kind === 'row' && current.parentAlias) {
        focusAppsKey(model, appsGroupKey(current.parentAlias));
        model.detailOffset = 0;
        return 'render';
      }
    }
    model.pane = reduceTerminalPaneState(model.pane, {
      type: 'focus',
      pane: name === 'left' ? 'primary' : 'secondary',
    });
    return 'render';
  }
  if (name === 'enter') {
    const current = selectedAppsItem(model);
    if (model.view === 'list' && current?.kind === 'group') {
      if (model.query.length === 0) toggleGroupFold(model, current.group.alias);
      return 'render';
    }
    if (current?.kind === 'group') {
      model.message = `Select a role inside ${current.group.alias} for process details.`;
      return 'render';
    }
    model.view = 'status';
    model.detailOffset = 0;
  }
  if (text === 'l' || text === 'f') {
    const current = selectedAppsItem(model);
    if (current?.kind === 'group') {
      model.message = `Select a role inside ${current.group.alias} to read ${text === 'l' ? 'logs' : 'failures'}.`;
      return 'render';
    }
    if (
      (model.nodeMode === 'single' && model.activeNodeAlias !== 'local') ||
      (current?.kind === 'row' && current.origin?.isRemote === true)
    ) {
      model.message =
        'Logs and failures for remote nodes are unavailable in local console; inspect on the target host';
      return 'render';
    }
    model.view = text === 'l' ? 'logs' : 'failures';
  }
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
    const { maxOffset, pageSize } = detailScrollBounds(model);
    model.detailOffset = Math.max(
      0,
      Math.min(maxOffset, model.detailOffset + delta + page * pageSize),
    );
    if (name === 'home') model.detailOffset = 0;
    if (name === 'end') model.detailOffset = maxOffset;
  } else if (model.view === 'list') {
    const previousKey = model.collection.selectedKey;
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
    if (model.collection.selectedKey !== previousKey) {
      model.detailOffset = 0;
      delete model.message;
    }
  }
  return 'render';
}
