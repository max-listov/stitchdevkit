import type { HostAppsRestartResult } from '../host-apps/contract-events.ts';
import { reduceTerminalOperationState } from '../terminal-core.ts';
import {
  appendAppsFeed,
  createAppsConsoleModel,
  reconcileAppsCollection,
  reconcileAppsEvidence,
  resizeAppsConsole,
  selectedAppsRow,
} from './console-model.ts';
import { navigateAppsConsole } from './console-navigation.ts';
import type { AppsOperator } from './resident-authority.ts';
import { createAppsTerminalSession } from './terminal-session.ts';
import { renderAppsTui } from './tui.ts';

export async function runAppsConsole(input: {
  operator: AppsOperator;
  write: (text: string) => void;
  columns?: () => number;
  rows?: () => number;
  readKey?: () => string | null;
  refreshMs?: number;
  maxRefreshes?: number;
}): Promise<number> {
  const model = createAppsConsoleModel(
    input.columns?.() ?? process.stdout.columns ?? 100,
    input.rows?.() ?? process.stdout.rows ?? 24,
  );
  let done = false;
  let inventoryBusy = false;
  let evidenceBusy = false;
  let generation = 0;
  let refreshes = 0;
  let inventoryAbort: AbortController | undefined;
  let evidenceAbort: AbortController | undefined;
  let refreshTimer: ReturnType<typeof setTimeout> | undefined;
  let restartAbort: AbortController | undefined;
  let restartTask: Promise<HostAppsRestartResult> | undefined;
  let restartPending = false;
  let closeTerminal: () => void = () => undefined;
  let resolveClosed: () => void = () => undefined;
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  const stop = () => {
    if (done) return;
    done = true;
    clearTimeout(refreshTimer);
    inventoryAbort?.abort();
    evidenceAbort?.abort();
    if (restartPending) restartAbort?.abort();
    closeTerminal();
    resolveClosed();
  };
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
  const readEvidence = (refresh = false) => {
    if (reconcileAppsEvidence(model)) {
      generation += 1;
      evidenceAbort?.abort();
    }
    const key = model.feed.key;
    const row = selectedAppsRow(model);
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
    inventoryAbort = new AbortController();
    const signal = inventoryAbort.signal;
    void input.operator
      .snapshot({ signal, timeoutMs: 2_000 })
      .then((snapshot) => {
        if (done || signal.aborted) return;
        reconcileAppsCollection(model, snapshot);
        model.inventory = 'ready';
        delete model.inventoryMessage;
        syncDimensions();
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
        else
          refreshTimer = setTimeout(
            readInventory,
            Math.max(input.readKey ? 15 : 100, input.refreshMs ?? 1_000),
          );
      });
  };
  const confirmRestart = () => {
    const frozen = model.frozen;
    if (!frozen || model.operation.status !== 'confirming') return;
    model.operation = reduceTerminalOperationState(model.operation, { type: 'confirm' });
    render();
    restartAbort = new AbortController();
    restartPending = true;
    restartTask = input.operator.restart(frozen.selector, frozen, {
      signal: restartAbort.signal,
      timeoutMs: 300_000,
    });
    void restartTask.then(
      (result) => {
        restartPending = false;
        if (done) return;
        model.operation = reduceTerminalOperationState(
          model.operation,
          result.status === 'restarted'
            ? { type: 'succeed', message: 'Restart completed' }
            : { type: 'fail', message: `Restart: ${result.status}` },
        );
        model.message = `restart: ${result.status}${result.status === 'stale-revision' ? ' · target changed; select and confirm again' : ''}`;
        delete model.frozen;
        delete model.frozenLabel;
        model.view = 'status';
        readInventory();
        render();
      },
      () => {
        restartPending = false;
        if (done) return;
        model.operation = reduceTerminalOperationState(model.operation, {
          type: 'fail',
          message: 'Restart failed',
        });
        model.message = 'Restart failed · inspect owner diagnostics';
        render();
      },
    );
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
      if (action === 'confirm') confirmRestart();
      if (action === 'reload') {
        generation += 1;
        evidenceAbort?.abort();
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
    readInventory();
    await closed;
    if (restartTask && restartAbort?.signal.aborted) {
      // tolerates: a restart task that failed; the lines below print its status as unknown and the exit code is 130.
      const result = await restartTask.catch(() => undefined);
      input.write(
        result?.status === 'cancelled'
          ? `apps restart: cancelled · accepted runtime effect ${result.effect}\n`
          : `apps restart: ${result?.status ?? 'unknown'} · console closed after owner cleanup\n`,
      );
      exitCode = result?.status === 'restarted' ? 0 : 130;
    }
  } finally {
    stop();
    session.close();
  }
  return exitCode;
}
