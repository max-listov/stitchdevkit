import { reduceTerminalCollection, reduceTerminalPaneState } from '../terminal-core.ts';
import {
  type AppsConsoleModel,
  appsContentHeight,
  appsSplitPrimaryWidth,
  reconcileAppsCollection,
  reconcileReleasesCollection,
  releaseProjectIds,
  selectedRelease,
} from './console-model.ts';
import { hasActiveNodeActivity } from './console-telemetry.ts';
import { orderedPickerNodeAliases } from './tui-nodes-modal.ts';
import { buildReleaseStageLines } from './tui-releases-stages.ts';

export type AppsNavigationAction =
  | 'quit'
  | 'confirm'
  | 'reload'
  | 'pause-toggle'
  | 'save-config'
  | 'node-changed'
  | 'releases-opened'
  | 'render';

/** Cycle active node view: local -> peer 1 -> ... -> overlay -> local. */
export function cycleActiveNodeView(model: AppsConsoleModel): void {
  if (model.peerAliases.length === 0) {
    model.nodeMode = 'single';
    model.activeNodeAlias = 'local';
    return;
  }
  if (model.nodeMode === 'overlay') {
    model.nodeMode = 'single';
    model.activeNodeAlias = 'local';
  } else if (model.activeNodeAlias === 'local') {
    model.activeNodeAlias = model.peerAliases[0] ?? 'local';
  } else {
    const idx = model.peerAliases.indexOf(model.activeNodeAlias);
    if (idx >= 0 && idx + 1 < model.peerAliases.length) {
      model.activeNodeAlias = model.peerAliases[idx + 1] ?? 'local';
    } else {
      model.nodeMode = 'overlay';
      if (model.overlayEnabledPeers.size === 0) {
        for (const alias of model.peerAliases) model.overlayEnabledPeers.add(alias);
      }
    }
  }
  model.detailOffset = 0;
  delete model.message;
  reconcileAppsCollection(model);
}

/** Toggle single-node vs merged multi-node overlay mode. */
export function toggleOverlayView(model: AppsConsoleModel): void {
  if (model.nodeMode === 'overlay') {
    model.nodeMode = 'single';
  } else {
    if (model.peerAliases.length === 0) {
      model.message = 'No remote peer nodes configured for overlay mode.';
      return;
    }
    model.nodeMode = 'overlay';
    if (model.overlayEnabledPeers.size === 0) {
      for (const alias of model.peerAliases) model.overlayEnabledPeers.add(alias);
    }
  }
  model.detailOffset = 0;
  delete model.message;
  reconcileAppsCollection(model);
}

/** Handle keyboard input inside the `N` Nodes & Overlay picker modal. */
export function navigateNodesModal(
  model: AppsConsoleModel,
  text: string,
  name: string,
): AppsNavigationAction {
  const aliases = orderedPickerNodeAliases(model);
  if (name === 'escape' || text === 'b' || text === 'N') {
    model.view = 'list';
    return 'render';
  }
  if (name === 'down' || text === 'j') {
    model.nodesCursor = Math.min(aliases.length - 1, model.nodesCursor + 1);
    return 'render';
  }
  if (name === 'up' || text === 'k') {
    model.nodesCursor = Math.max(0, model.nodesCursor - 1);
    return 'render';
  }
  if (text === ' ') {
    const alias = aliases[model.nodesCursor];
    if (alias && alias !== 'local') {
      if (model.overlayEnabledPeers.has(alias)) model.overlayEnabledPeers.delete(alias);
      else model.overlayEnabledPeers.add(alias);
      reconcileAppsCollection(model);
      return 'node-changed';
    }
    return 'render';
  }
  if (name === 'enter') {
    const alias = aliases[model.nodesCursor] ?? 'local';
    model.nodeMode = 'single';
    model.activeNodeAlias = alias;
    model.view = 'list';
    model.detailOffset = 0;
    delete model.message;
    reconcileAppsCollection(model);
    return 'node-changed';
  }
  if (text === 'm') {
    toggleOverlayView(model);
    model.view = 'list';
    return 'node-changed';
  }
  if (text === 'd') return 'save-config';
  return 'render';
}

/** Handle keyboard input inside the `2 Releases` management & stage breakdown view. */
export function navigateReleasesView(
  model: AppsConsoleModel,
  text: string,
  name: string,
): AppsNavigationAction {
  if (name === 'escape' || text === 'b' || text === '1') {
    model.view = 'list';
    model.detailOffset = 0;
    return 'render';
  }
  if (text === 'g') {
    if (model.releasesScope === 'global') {
      const projects = releaseProjectIds(model);
      const selected = selectedRelease(model);
      model.releasesScope = 'project';
      model.releasesProjectId =
        model.releasesProjectId ?? selected?.projectId ?? projects[0] ?? null;
    } else {
      model.releasesScope = 'global';
    }
    model.releasesDetailOffset = 0;
    reconcileReleasesCollection(model);
    return 'render';
  }
  if (text === '[' || text === ']') {
    const projects = releaseProjectIds(model);
    if (projects.length > 0) {
      const idx = model.releasesProjectId
        ? projects.indexOf(model.releasesProjectId)
        : -1;
      const next =
        text === ']'
          ? (idx + 1) % projects.length
          : (idx - 1 + projects.length) % projects.length;
      model.releasesScope = 'project';
      model.releasesProjectId = projects[next] ?? null;
      model.releasesDetailOffset = 0;
      reconcileReleasesCollection(model);
    }
    return 'render';
  }
  if (text === 'i') {
    model.inspectorVisible = !model.inspectorVisible;
    return 'render';
  }
  if (name === 'tab') {
    model.pane = reduceTerminalPaneState(model.pane, { type: 'toggle-focus' });
    return 'render';
  }
  if (name === 'left' || name === 'right') {
    model.pane = reduceTerminalPaneState(model.pane, {
      type: 'focus',
      pane: name === 'left' ? 'primary' : 'secondary',
    });
    return 'render';
  }
  const delta =
    name === 'down' || text === 'j' ? 1 : name === 'up' || text === 'k' ? -1 : 0;
  const page = name === 'page-down' ? 1 : name === 'page-up' ? -1 : 0;
  if (model.pane.mode === 'split' && model.pane.focus === 'secondary') {
    const chosen = selectedRelease(model);
    const hasActivity = hasActiveNodeActivity(model.nodeActivity);
    const capacity = Math.max(1, appsContentHeight(model.height, hasActivity) - 1);
    const bodyHeight = Math.max(1, capacity - 4);
    const tableWidth = appsSplitPrimaryWidth(model.width);
    const innerWidth = Math.max(1, Math.max(16, model.width - tableWidth - 1) - 4);
    const totalLines = chosen
      ? buildReleaseStageLines({
          release: chosen,
          nowMs: Date.now(),
          innerWidth,
        }).length
      : 0;
    const maxOffset = Math.max(0, totalLines - bodyHeight);
    model.releasesDetailOffset = Math.max(
      0,
      Math.min(maxOffset, model.releasesDetailOffset + delta + page * bodyHeight),
    );
    if (name === 'home') model.releasesDetailOffset = 0;
    if (name === 'end') model.releasesDetailOffset = maxOffset;
    return 'render';
  }
  const prevKey = model.releasesCollection.selectedKey;
  if (delta || page) {
    model.releasesCollection = reduceTerminalCollection(model.releasesCollection, {
      type: 'move',
      delta: delta || page * model.releasesCollection.capacity,
    });
  }
  if (name === 'home' || name === 'end') {
    model.releasesCollection = reduceTerminalCollection(model.releasesCollection, {
      type: 'move',
      delta:
        name === 'home'
          ? -model.releasesCollection.keys.length
          : model.releasesCollection.keys.length,
    });
  }
  if (model.releasesCollection.selectedKey !== prevKey) {
    model.releasesDetailOffset = 0;
  }
  return 'render';
}
