#!/usr/bin/env bun
import { type FSWatcher, watch } from 'node:fs';
import path from 'node:path';
import {
  ambientEnvironmentWithoutInspector,
  type CommandEnvironment,
  signalExitStatus,
} from '../packages/sdk/src/command.ts';
import {
  runTerminalCommand,
  TerminalCommandSignal,
} from '../packages/sdk/src/terminal-command.ts';

const REPO_ROOT = path.resolve(import.meta.dirname, '..');
const CLI_ENTRY = path.join(REPO_ROOT, 'packages/sdk/release/src/apps/cli.ts');
const WATCH_DIRECTORIES = [
  path.join(REPO_ROOT, 'packages/sdk/release/src/apps'),
  path.join(REPO_ROOT, 'packages/sdk/release/src/terminal'),
];
const DEBOUNCE_MS = 150;
const STOP_TIMEOUT_MS = 1_500;
const TERMINAL_RESTORE = '\u001b[?2004l\u001b[?25h\u001b[?1049l';

class HotReloadAbort extends Error {
  constructor() {
    super('apps-dev-hot-reload');
    this.name = 'HotReloadAbort';
  }
}

function isReloadableSourceEvent(filename: string | Buffer | null): boolean {
  if (!filename) return true;
  const text = typeof filename === 'string' ? filename : filename.toString('utf8');
  return text.endsWith('.ts') && !text.endsWith('.test.ts') && !text.endsWith('.d.ts');
}

function runAppsChild(
  args: readonly string[],
  environment: CommandEnvironment,
  signal?: AbortSignal,
): Promise<number> {
  return runTerminalCommand({
    argv: [process.execPath, CLI_ENTRY, ...args],
    cwd: REPO_ROOT,
    environment,
    ...(signal === undefined ? {} : { signal }),
    stop: { target: 'leader', graceMs: STOP_TIMEOUT_MS },
  });
}

async function runHotReloadPreview(args: readonly string[]): Promise<number> {
  const environment = ambientEnvironmentWithoutInspector();
  const interactiveTui =
    args.length === 0 && Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY);

  if (!interactiveTui) {
    try {
      return await runAppsChild(args, environment);
    } catch (error) {
      if (error instanceof TerminalCommandSignal) return signalExitStatus(error.signal);
      throw error;
    }
  }

  let shuttingDown = false;
  let shutdownSignal: NodeJS.Signals | null = null;
  let reloadRequested = false;
  let reloadQueued = false;
  let waitingForSave = false;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let activeController: AbortController | null = null;
  let wakeWaiter: (() => void) | null = null;
  const watchers: FSWatcher[] = [];

  const closeWatchers = () => {
    clearTimeout(debounceTimer);
    for (const watcher of watchers) {
      try {
        watcher.close();
      } catch {
        // tolerates: closing an already closed directory watcher on exit.
      }
    }
    watchers.length = 0;
  };

  const triggerReload = () => {
    if (shuttingDown) return;
    if (waitingForSave) {
      waitingForSave = false;
      const wake = wakeWaiter;
      wakeWaiter = null;
      wake?.();
      return;
    }
    if (reloadRequested) {
      reloadQueued = true;
      return;
    }
    reloadRequested = true;
    const controller = activeController;
    if (controller && !controller.signal.aborted) {
      controller.abort(new HotReloadAbort());
    }
  };

  const scheduleReload = (filename: string | Buffer | null) => {
    if (shuttingDown || !isReloadableSourceEvent(filename)) return;
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(triggerReload, DEBOUNCE_MS);
  };

  for (const directory of WATCH_DIRECTORIES) {
    try {
      watchers.push(
        watch(directory, { persistent: true }, (_event, filename) =>
          scheduleReload(filename),
        ),
      );
    } catch {
      // tolerates: watcher setup failure on an optional directory still leaves the preview runnable.
    }
  }

  const onSignal = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    shutdownSignal = signal;
    waitingForSave = false;
    clearTimeout(debounceTimer);
    const wake = wakeWaiter;
    wakeWaiter = null;
    wake?.();
    const controller = activeController;
    if (controller && !controller.signal.aborted) {
      controller.abort(new TerminalCommandSignal(signal));
    }
  };

  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, onSignal);

  let finalExitCode = 0;
  try {
    while (!shuttingDown) {
      reloadRequested = false;
      reloadQueued = false;
      const startedAt = Date.now();
      const controller = new AbortController();
      activeController = controller;
      let exitCode: number;
      try {
        exitCode = await runAppsChild(args, environment, controller.signal);
      } catch (error) {
        if (error instanceof HotReloadAbort) {
          exitCode = 0;
        } else if (error instanceof TerminalCommandSignal) {
          finalExitCode = signalExitStatus(error.signal);
          break;
        } else {
          throw error;
        }
      } finally {
        activeController = null;
      }

      if (shuttingDown) {
        finalExitCode =
          shutdownSignal !== null ? signalExitStatus(shutdownSignal) : exitCode;
        break;
      }

      if (reloadRequested || reloadQueued) {
        continue;
      }

      const elapsedMs = Date.now() - startedAt;
      if (exitCode !== 0 && elapsedMs < 1_500) {
        process.stderr.write(
          `\u001b[1;31m[apps-dev]\u001b[0m reload failed (exit ${exitCode}) — fix the edit and save to retry, or press Ctrl+C to quit\n`,
        );
        waitingForSave = true;
        await new Promise<void>((resolve) => {
          wakeWaiter = resolve;
        });
        continue;
      }

      finalExitCode = exitCode;
      break;
    }
    if (shutdownSignal !== null) {
      finalExitCode = signalExitStatus(shutdownSignal);
    }
  } finally {
    closeWatchers();
    for (const signal of signals) process.off(signal, onSignal);
    try {
      process.stdout.write(TERMINAL_RESTORE);
    } catch {
      // tolerates: stdout already closed before final terminal mode restoration.
    }
  }
  return finalExitCode;
}

if (import.meta.main) {
  process.exitCode = await runHotReloadPreview(Bun.argv.slice(2));
}
