import type { HostAppRow } from '../host-apps/contract.ts';
import type {
  HostAppFailureEventSlice,
  HostAppsLogSlice,
  HostAppsRestartResult,
} from '../host-apps/contract-events.ts';
import type { HostAppsReadOptions } from '../host-apps/read-options.ts';
import { reduceTerminalOperationState } from '../terminal-core.ts';
import { createAppsBackgroundController } from './console-background.ts';
import type { AppsPendingAction, AppsUnitController } from './console-control.ts';
import {
  type AppsConsoleModel,
  appendAppsFeed,
  createAppsConsoleModel,
  reconcileAppsCollection,
  reconcileAppsEvidence,
  resizeAppsConsole,
  selectedAppsItem,
} from './console-model.ts';
import { navigateAppsConsole } from './console-navigation.ts';
import type { AppsPeerFetcher } from './console-nodes.ts';
import type { AppsReleaseEntry } from './console-releases.ts';
import type { AppsHostMetrics, AppsNodeActivity } from './console-telemetry.ts';
import { createDefaultAppsUnitController } from './console-unit-controller.ts';
import type { AppsOperator } from './resident-authority.ts';
import { createAppsTerminalSession } from './terminal-session.ts';
import { renderAppsTui } from './tui.ts';

function clearPendingControl(model: AppsConsoleModel): void {
  delete model.pendingAction;
  delete model.frozen;
  delete model.frozenLabel;
}

function applyUnitControlResult(
  model: AppsConsoleModel,
  pending: AppsPendingAction,
  result: { readonly status: string; readonly detail?: string },
): void {
  const pastVerb =
    pending.action === 'stop'
      ? 'Stopped'
      : pending.action === 'start'
        ? 'Started'
        : pending.action === 'remove'
          ? 'Removed'
          : 'Restarted';
  model.operation = reduceTerminalOperationState(
    model.operation,
    result.status === 'ok'
      ? { type: 'succeed', message: `${pastVerb} ${pending.label}` }
      : { type: 'fail', message: `${pending.action}: ${result.status}` },
  );
  model.message =
    result.status === 'ok'
      ? `${pastVerb} ${pending.label}`
      : `${pending.action} ${pending.label} ${result.status}${result.detail ? ` · ${result.detail}` : ''}`;
  clearPendingControl(model);
}

function applyOperatorRestartResult(
  model: AppsConsoleModel,
  result: HostAppsRestartResult,
): void {
  model.operation = reduceTerminalOperationState(
    model.operation,
    result.status === 'restarted'
      ? { type: 'succeed', message: 'Restart completed' }
      : { type: 'fail', message: `Restart: ${result.status}` },
  );
  model.message = `restart: ${result.status}${result.status === 'stale-revision' ? ' · target changed; select and confirm again' : ''}`;
  clearPendingControl(model);
  model.view = 'status';
}

function applyEvidenceSlice(
  model: AppsConsoleModel,
  slice: HostAppsLogSlice | HostAppFailureEventSlice,
): void {
  if (slice.status !== 'ok') {
    model.feed.status = 'refused';
    model.feed.message = `${slice.status}: ${'reason' in slice ? slice.reason : 'cursor-expired'} · previous evidence retained · R reload`;
    return;
  }
  appendAppsFeed(
    model.feed,
    'lines' in slice
      ? slice.lines
      : slice.events.map(
          (event) =>
            `${event.occurredAt}  ${event.kind}  ${event.serviceResult ?? ''}  ${event.exitStatus ?? ''}`,
        ),
  );
  model.feed.cursor = slice.cursor;
  model.feed.status = 'ready';
  model.feed.capturedAt = new Date().toISOString();
  delete model.feed.message;
}

function createActionConfirmationRunner(deps: {
  readonly model: AppsConsoleModel;
  readonly operator: AppsOperator;
  readonly controlUnits: AppsUnitController;
  readonly isDone: () => boolean;
  readonly render: () => void;
  readonly requestImmediateRefresh: () => void;
}) {
  const { model, operator, controlUnits, isDone, render, requestImmediateRefresh } = deps;
  let restartAbort: AbortController | undefined;
  let restartTask: Promise<HostAppsRestartResult> | undefined;
  let restartPending = false;
  let controlAbort: AbortController | undefined;
  let controlTask: Promise<unknown> | undefined;
  let controlPending = false;

  const confirm = () => {
    if (model.operation.status !== 'confirming') return;
    const pending = model.pendingAction;
    if (pending?.execution.kind === 'units') {
      model.operation = reduceTerminalOperationState(model.operation, {
        type: 'confirm',
      });
      render();
      controlAbort = new AbortController();
      controlPending = true;
      controlTask = controlUnits({
        action: pending.action,
        units: pending.execution.units,
        target: pending.execution.target,
        signal: controlAbort.signal,
      }).then(
        (result) => {
          controlPending = false;
          if (isDone()) return;
          applyUnitControlResult(model, pending, result);
          requestImmediateRefresh();
          render();
        },
        (caught) => {
          controlPending = false;
          if (isDone()) return;
          const detail = caught instanceof Error ? caught.message : String(caught);
          applyUnitControlResult(model, pending, { status: 'failed', detail });
          requestImmediateRefresh();
          render();
        },
      );
      return;
    }

    const frozen =
      pending?.execution.kind === 'operator-restart'
        ? pending.execution.frozen
        : model.frozen;
    if (!frozen) return;
    model.operation = reduceTerminalOperationState(model.operation, { type: 'confirm' });
    render();
    restartAbort = new AbortController();
    restartPending = true;
    restartTask = operator.restart(frozen.selector, frozen, {
      signal: restartAbort.signal,
      surface: 'apps-console',
      timeoutMs: 300_000,
    });
    void restartTask.then(
      (result) => {
        restartPending = false;
        if (isDone()) return;
        applyOperatorRestartResult(model, result);
        requestImmediateRefresh();
        render();
      },
      () => {
        restartPending = false;
        if (isDone()) return;
        model.operation = reduceTerminalOperationState(model.operation, {
          type: 'fail',
          message: 'Restart failed',
        });
        model.message = 'Restart failed · inspect owner diagnostics';
        delete model.pendingAction;
        render();
      },
    );
  };

  const abortPending = () => {
    if (restartPending) restartAbort?.abort();
    if (controlPending) controlAbort?.abort();
  };

  const finalizeAfterClose = async (write: (text: string) => void): Promise<number> => {
    let exitCode = 0;
    if (restartTask && restartAbort?.signal.aborted) {
      // tolerates: a restart task that failed; the lines below print its status as unknown and the exit code is 130.
      const result = await restartTask.catch(() => undefined);
      write(
        result?.status === 'cancelled'
          ? `apps restart: cancelled · accepted runtime effect ${result.effect}\n`
          : `apps restart: ${result?.status ?? 'unknown'} · console closed after owner cleanup\n`,
      );
      exitCode = result?.status === 'restarted' ? 0 : 130;
    }
    if (controlTask && controlAbort?.signal.aborted) {
      // tolerates: unit control task rejection after operator closed console; exit code reports cancellation.
      await controlTask.catch(() => undefined);
      exitCode = 130;
    }
    return exitCode;
  };

  return { confirm, abortPending, finalizeAfterClose };
}

export async function runAppsConsole(input: {
  operator: AppsOperator;
  write: (text: string) => void;
  columns?: () => number;
  rows?: () => number;
  readKey?: () => string | null;
  refreshMs?: number;
  maxRefreshes?: number;
  readHostMetrics?: () => Promise<AppsHostMetrics | undefined>;
  readNodeActivity?: (
    options?: HostAppsReadOptions,
  ) => Promise<AppsNodeActivity | undefined>;
  controlUnits?: AppsUnitController;
  initialNode?: string;
  initialOverlay?: boolean;
  configPath?: string;
  policyDir?: string;
  peerFetcher?: AppsPeerFetcher;
  readLocalDomains?: (
    rows: readonly HostAppRow[],
    activity?: AppsNodeActivity,
  ) => Promise<ReadonlyMap<string, readonly string[]>>;
  readLocalReleases?: (localNodeId: string) => Promise<readonly AppsReleaseEntry[]>;
}): Promise<number> {
  const controlUnits = input.controlUnits ?? createDefaultAppsUnitController();
  const effectiveRefreshMs = Math.max(input.readKey ? 15 : 100, input.refreshMs ?? 1_500);
  const model = createAppsConsoleModel(
    input.columns?.() ?? process.stdout.columns ?? 100,
    input.rows?.() ?? process.stdout.rows ?? 24,
    effectiveRefreshMs,
  );
  let done = false;
  let inventoryBusy = false;
  let inventoryRefreshQueued = false;
  let evidenceBusy = false;
  let generation = 0;
  let refreshes = 0;
  let inventoryAbort: AbortController | undefined;
  let evidenceAbort: AbortController | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let closeTerminal: () => void = () => undefined;
  let resolveClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const render = () => {
    if (!done) session.draw(renderAppsTui(model));
  };
  const syncDimensions = () => {
    resizeAppsConsole(
      model,
      input.columns?.() ?? process.stdout.columns ?? 100,
      input.rows?.() ?? process.stdout.rows ?? 24,
    );
  };
  const background = createAppsBackgroundController({
    model,
    deps: input,
    isDone: () => done,
    onChange: () => {
      syncDimensions();
      render();
    },
  });
  const requestImmediateRefresh = () => {
    if (done) return;
    clearTimeout(refreshTimer);
    if (inventoryBusy) {
      inventoryRefreshQueued = true;
      return;
    }
    readInventory();
  };
  const actions = createActionConfirmationRunner({
    model,
    operator: input.operator,
    controlUnits,
    isDone: () => done,
    render,
    requestImmediateRefresh,
  });
  const stop = () => {
    if (done) return;
    done = true;
    clearTimeout(refreshTimer);
    background.stop();
    inventoryAbort?.abort();
    evidenceAbort?.abort();
    actions.abortPending();
    closeTerminal();
    resolveClosed();
  };
  const readEvidence = (refresh = false) => {
    if (reconcileAppsEvidence(model)) {
      generation += 1;
      evidenceAbort?.abort();
    }
    const key = model.feed.key;
    const selectedItem = selectedAppsItem(model);
    const row =
      selectedItem?.kind === 'row' &&
      selectedItem.origin?.isRemote !== true &&
      !(model.nodeMode === 'single' && model.activeNodeAlias !== 'local')
        ? selectedItem.row
        : undefined;
    if (
      !key ||
      !row ||
      evidenceBusy ||
      done ||
      model.feed.status === 'refused' ||
      (!refresh && model.feed.status !== 'idle')
    )
      return;
    const activeGeneration = generation;
    evidenceBusy = true;
    evidenceAbort = new AbortController();
    const signal = evidenceAbort.signal;
    model.feed.status = 'loading';
    render();
    const task =
      model.view === 'logs'
        ? input.operator.logSlice(row.selector, 200, model.feed.cursor, {
            signal,
            timeoutMs: 2_000,
          })
        : input.operator.failureEventSlice(row.selector, 200, model.feed.cursor, {
            signal,
            timeoutMs: 2_000,
          });
    void task
      .then(
        (slice) => {
          if (done || signal.aborted || generation !== activeGeneration) return;
          applyEvidenceSlice(model, slice);
        },
        () => {
          if (done || signal.aborted || generation !== activeGeneration) return;
          model.feed.status = 'stale';
          model.feed.message =
            'Evidence read failed · previous evidence retained · R reload';
        },
      )
      .finally(() => {
        evidenceBusy = false;
        if (done) return;
        render();
        if (generation !== activeGeneration) readEvidence();
      });
  };
  const readInventory = () => {
    if (inventoryBusy || done) return;
    inventoryBusy = true;
    inventoryRefreshQueued = false;
    inventoryAbort = new AbortController();
    const signal = inventoryAbort.signal;
    const snapshotTask = input.operator.snapshot({ signal, timeoutMs: 2_000 });
    const activityTask = input.readNodeActivity
      ? // tolerates: optional node-activity telemetry failure never blocks primary inventory display.
        input.readNodeActivity({ signal, timeoutMs: 3_500 }).catch(() => undefined)
      : Promise.resolve(undefined);
    const hostTask = input.readHostMetrics
      ? // tolerates: optional host telemetry failure leaves host strip omitted without failing inventory.
        input.readHostMetrics().catch(() => undefined)
      : Promise.resolve(undefined);
    void Promise.all([snapshotTask, activityTask, hostTask])
      .then(([snapshot, activity, hostMetrics]) => {
        if (done || signal.aborted) return;
        if (input.readNodeActivity) {
          if (activity !== undefined) model.nodeActivity = activity;
          else delete model.nodeActivity;
        }
        if (input.readHostMetrics) {
          if (hostMetrics !== undefined) model.hostMetrics = hostMetrics;
          else delete model.hostMetrics;
        }
        syncDimensions();
        reconcileAppsCollection(model, snapshot);
        model.inventory = 'ready';
        model.refreshCount += 1;
        delete model.inventoryMessage;
        background.onLocalInventoryUpdated();
      })
      .catch(() => {
        if (done || signal.aborted) return;
        model.inventory = 'stale';
        model.inventoryMessage = 'Node read failed · previous inventory retained';
      })
      .finally(() => {
        inventoryBusy = false;
        refreshes += 1;
        if (done) return;
        render();
        readEvidence(true);
        if (refreshes >= (input.maxRefreshes ?? Number.POSITIVE_INFINITY)) stop();
        else if (inventoryRefreshQueued) readInventory();
        else if (!model.paused)
          refreshTimer = setTimeout(readInventory, effectiveRefreshMs);
      });
  };
  const session = createAppsTerminalSession({
    write: input.write,
    readKey: input.readKey,
    onClose: stop,
    onResize: () => {
      syncDimensions();
      render();
    },
    onKey: (key) => {
      if (done) return;
      const action = navigateAppsConsole(model, key);
      if (action === 'quit') {
        stop();
        return;
      }
      if (action === 'confirm') actions.confirm();
      if (action === 'save-config') background.saveConfig();
      if (action === 'node-changed') background.onNodeChanged();
      if (action === 'releases-opened') background.onReleasesOpened();
      if (action === 'reload') {
        generation += 1;
        evidenceAbort?.abort();
      }
      if (action === 'pause-toggle') {
        clearTimeout(refreshTimer);
        if (!model.paused) readInventory();
      }
      syncDimensions();
      render();
      readEvidence();
    },
  });
  closeTerminal = session.close;
  let exitCode = 0;
  try {
    render();
    background.start();
    readInventory();
    await closed;
    exitCode = await actions.finalizeAfterClose(input.write);
  } finally {
    stop();
    session.close();
  }
  return exitCode;
}
