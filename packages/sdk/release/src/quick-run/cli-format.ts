import type { ExportQuickRunResult } from './export.ts';
import type {
  DeleteQuickRunResult,
  RestartQuickRunResult,
  StartQuickRunResult,
  StopQuickRunResult,
} from './lifecycle.ts';
import type { QuickRunStatusEntry } from './observe.ts';

/** Usage summary for `devkit process` / `devkit-dev` quick-run commands. */
export function renderQuickRunHelpText(program = 'devkit process'): string {
  return [
    `Usage: ${program} <run|start|list|status|logs|restart|stop|delete|export> [options]`,
    '',
    'Commands (no declaration file required):',
    '  run [options] [--] <cmd> [args...]   Launch a script or binary as a managed systemd/launchd service',
    '  start [options] [--] <cmd> [args...] Same as run',
    '  list                                 List quick-run services on this node',
    '  status <name>                        Show live state, PID, memory, and boot enablement',
    '  logs <name> [-n <N>] [-f]            Read or follow service logs (journald on Linux, log file on macOS)',
    '  restart <name>                       Restart an owned quick-run process',
    '  stop <name>                          Stop an owned quick-run process (keeps service definition)',
    '  delete <name>                        Stop, disable, and remove the quick-run service definition',
    '  export <name> [--out <file>]         Generate a valid devkit.dev.ts for the same process',
    '',
    'Options for run/start (place before <cmd>):',
    '  --name <slug>          Explicit process name (default: derived from cwd and script)',
    '  --cwd <dir>            Working directory (default: current working directory)',
    '  --env <KEY=VALUE>      Inline environment variable (repeatable)',
    '  --env-file <path>      Verified non-symlink environment file',
    '  --port <1..65535>      Inject PORT=<n> into the service environment',
    '  --memory-mb <n>        MemoryMax ceiling in MiB (default: node-profile or 512)',
    '  --cpu-percent <n>      CPUQuota percentage (default: node-profile or 100)',
    '  --user <name>          Target POSIX account (non-root by default)',
    '  --group <name>         Target POSIX group',
    '  --allow-root           Explicitly permit User=root when cwd is root-owned',
    '  --bun-path <path>      Explicit absolute path to bun executable',
    '  --restart <policy>     Restart policy: on-failure (default), always, or no',
    '  --stop-timeout-ms <ms> Graceful stop timeout before SIGKILL in ms (1000..600000, default: 15000)',
    '  --process-type <type>  macOS launchd ProcessType: Background, Standard, Adaptive, or Interactive',
    '  --json                 Emit machine-readable JSON output',
    '',
    'Options for logs / export:',
    '  -n, --lines <count>    Number of journal lines to show (logs, default 100)',
    '  -f, --follow           Follow live journal output (logs)',
    '  --out <file>           Write exported devkit.dev.ts to file (export)',
    '  --force                Overwrite an existing --out file (export)',
    '  --slice <name.slice>   Optional slice override in exported devkit.dev.ts (export)',
  ].join('\n');
}

/** One human-readable status line for a quick-run process. */
export function formatQuickRunStatusLine(entry: QuickRunStatusEntry): string {
  const pid = entry.mainPid !== null ? ` pid=${entry.mainPid}` : '';
  const mem =
    entry.memoryCurrentBytes !== null
      ? ` mem=${Math.round(entry.memoryCurrentBytes / (1024 * 1024))}MiB`
      : '';
  const port = entry.port !== null ? ` port=${entry.port}` : '';
  const log = entry.logPath !== undefined ? ` log=${entry.logPath}` : '';
  const processType =
    entry.processType !== undefined ? ` processType=${entry.processType}` : '';
  return `${entry.name} (${entry.unit}): ${entry.activeState}/${entry.subState} boot=${entry.enabledState}${pid}${mem}${port}${log} limit=${entry.memoryMb}MiB/${entry.cpuPercent}% stop=${entry.stopTimeoutMs}ms${processType} cwd=${entry.cwd}`;
}

export function formatQuickRunStartText(result: StartQuickRunResult): string[] {
  const verb =
    result.action === 'created'
      ? 'Started'
      : result.action === 'updated'
        ? 'Updated and restarted'
        : 'Running';
  return [
    `${verb} quick-run "${result.process.name}" (${result.process.unit}) as ${result.user}:${result.group}`,
    `  ${formatQuickRunStatusLine(result.process)}`,
  ];
}

export function formatQuickRunListText(
  entries: readonly QuickRunStatusEntry[],
): string[] {
  if (entries.length === 0) return ['No quick-run processes installed on this node.'];
  return entries.map((entry) => formatQuickRunStatusLine(entry));
}

export function formatQuickRunStopText(result: StopQuickRunResult): string[] {
  return [
    `${result.wasActive ? 'Stopped' : 'Already stopped'} quick-run "${result.name}" (${result.unit})`,
    `  ${formatQuickRunStatusLine(result.process)}`,
  ];
}

export function formatQuickRunRestartText(result: RestartQuickRunResult): string[] {
  return [
    `Restarted quick-run "${result.name}" (${result.unit})`,
    `  ${formatQuickRunStatusLine(result.process)}`,
  ];
}

export function formatQuickRunDeleteText(result: DeleteQuickRunResult): string[] {
  return [`Deleted quick-run "${result.name}" (${result.unit})`];
}

export function formatQuickRunExportText(result: ExportQuickRunResult): string[] {
  if (result.path !== null) {
    return [
      `Exported "${result.name}" to ${result.path}`,
      ...result.warnings.map((warning) => `  warning: ${warning}`),
    ];
  }
  return [result.contents.trimEnd()];
}
