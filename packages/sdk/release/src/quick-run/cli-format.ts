import type { ExportQuickRunResult } from './export.ts';
import type {
  DeleteQuickRunResult,
  RestartQuickRunResult,
  StartQuickRunResult,
  StopQuickRunResult,
} from './lifecycle.ts';
import type { QuickRunStatusEntry } from './observe.ts';

/** Usage summary for `devkit process` commands. */
export function renderQuickRunHelpText(program = 'devkit process'): string {
  return [
    `Usage: ${program} <run|start|update|list|status|logs|restart|stop|delete|export> [options]`,
    '',
    'Commands (ad-hoc managed daemons without a declaration file):',
    '  run [options] [--] <cmd> [args...]   Launch a script or binary as a managed systemd/launchd daemon',
    '  start [options] [--] <cmd> [args...] Same as run',
    '  update <name> [options]              Update env, limits, boot, processType, or environment in place',
    '  list                                 List ad-hoc managed processes on this node',
    '  status <name>                        Show live state, PID, memory, environment, and boot enablement',
    '  logs <name> [options]                Read, filter, follow, or (macOS) flush service logs',
    '  restart <name>                       Restart an owned ad-hoc process',
    '  stop <name> [--persist]              Stop an owned ad-hoc process (--persist also disables boot auto-start)',
    '  delete <name>                        Stop, disable, and remove the ad-hoc service definition',
    '  export <name|--project <id>> [opts]  Generate a valid devkit.dev.ts for one process or all processes of a project',
    '',
    'Options for run/start (place before <cmd>) and update:',
    '  --name <slug>          Explicit process name (default: derived from cwd and script)',
    '  --project <id>         Explicit project id for grouping (--clear-project in update)',
    '  --environment <slug>   Deployment environment (default: local; e.g. local, development, stage, production)',
    '  --cwd <dir>            Working directory (default: current working directory, run/start only)',
    '  --env <KEY=VALUE>      Inline environment variable (repeatable)',
    '  --unset-env <KEY>      Remove an inline environment variable (update only, repeatable)',
    '  --env-file <path>      Verified non-symlink environment file (--clear-env-file in update)',
    '  --port <1..65535>      Inject PORT=<n> into the service environment (--clear-port in update)',
    '  --memory-mb <n>        MemoryMax ceiling in MiB (default: node-profile or 512)',
    '  --cpu-percent <n>      CPUQuota percentage (default: node-profile or 100)',
    '  --user <name>          Target POSIX account (non-root by default, run/start only)',
    '  --group <name>         Target POSIX group (run/start only)',
    '  --allow-root           Explicitly permit User=root when cwd is root-owned (run/start only)',
    '  --bun-path <path>      Explicit absolute path to bun executable (run/start only)',
    '  --restart <policy>     Restart policy: on-failure (default), always, or no',
    '  --stop-timeout-ms <ms> Graceful stop timeout before SIGKILL in ms (1000..600000, default: 15000)',
    '  --process-type <type>  macOS launchd ProcessType: Background, Standard, Adaptive, or Interactive (--clear-process-type in update)',
    '  --no-boot              Do not auto-start on boot/login (alias for --boot manual)',
    '  --boot <auto|manual>   Boot auto-start policy (default: auto)',
    '  --readiness <url>      Loopback HTTP URL polled until ready after start (--clear-readiness in update)',
    '  --no-restart           Update the unit/plist without restarting the running process (update only)',
    '  --dry-run              Validate and render the unit/plist without writing files or touching systemd/launchd',
    '  --json                 Emit machine-readable JSON output',
    '',
    'Options for logs / stop / export:',
    '  -n, --lines <count>    Number of log lines to show (logs, default 100)',
    '  -f, --follow           Follow live log output (logs)',
    '  --since <when>         Filter logs since ISO-8601 instant or duration e.g. 15m, 1h (logs)',
    '  --match <text>         Filter logs containing literal substring (logs)',
    '  --flush                Truncate macOS LaunchAgent log file in place preserving inode (logs, macOS only)',
    '  --persist              Also disable auto-start at boot/login (stop)',
    '  --project <id>         Export all ad-hoc processes belonging to project id (export)',
    '  --out <file>           Write exported devkit.dev.ts to file (export)',
    '  --force                Overwrite an existing --out file (export)',
    '  --slice <name.slice>   Optional slice override in exported devkit.dev.ts (export)',
  ].join('\n');
}

/** One human-readable status line for an ad-hoc managed process. */
export function formatQuickRunStatusLine(entry: QuickRunStatusEntry): string {
  const earlier = entry.runsEarlierDefinition
    ? ' EARLIER-DEFINITION(restart to apply)'
    : '';
  const pid = entry.mainPid !== null ? ` pid=${entry.mainPid}` : '';
  const mem =
    entry.memoryCurrentBytes !== null
      ? ` mem=${Math.round(entry.memoryCurrentBytes / (1024 * 1024))}MiB`
      : '';
  const port = entry.port !== null ? ` port=${entry.port}` : '';
  const log = entry.logPath !== undefined ? ` log=${entry.logPath}` : '';
  const processType =
    entry.processType !== undefined ? ` processType=${entry.processType}` : '';
  const project = entry.project !== undefined ? ` project=${entry.project}` : '';
  const env = entry.environment !== 'local' ? ` env=${entry.environment}` : '';
  const readiness =
    entry.readinessUrl !== undefined ? ` readiness=${entry.readinessUrl}` : '';
  return `${entry.name} (${entry.unit}): ${entry.activeState}/${entry.subState} boot=${entry.enabledState}${earlier}${pid}${mem}${port}${log} limit=${entry.memoryMb}MiB/${entry.cpuPercent}% stop=${entry.stopTimeoutMs}ms${processType}${project}${env}${readiness} cwd=${entry.cwd}`;
}

export function formatQuickRunStartText(result: StartQuickRunResult): string[] {
  if (result.dryRun) {
    return [
      `Dry-run preview for process "${result.process.name}" (${result.process.unit}) -> ${result.unitPath}`,
      ...(result.contents !== undefined ? [result.contents.trimEnd()] : []),
    ];
  }
  const verb =
    result.action === 'created'
      ? 'Started'
      : result.action === 'updated'
        ? result.restarted === false
          ? 'Updated (not restarted)'
          : 'Updated and restarted'
        : 'Running';
  return [
    `${verb} process "${result.process.name}" (${result.process.unit}) as ${result.user}:${result.group}`,
    `  ${formatQuickRunStatusLine(result.process)}`,
  ];
}

export function formatQuickRunListText(
  entries: readonly QuickRunStatusEntry[],
): string[] {
  if (entries.length === 0) return ['No ad-hoc processes installed on this node.'];
  return entries.map((entry) => formatQuickRunStatusLine(entry));
}

export function formatQuickRunStopText(result: StopQuickRunResult): string[] {
  const suffix = result.persistedOffAtBoot ? ' (disabled at boot)' : '';
  return [
    `${result.wasActive ? 'Stopped' : 'Already stopped'} process "${result.name}" (${result.unit})${suffix}`,
    `  ${formatQuickRunStatusLine(result.process)}`,
  ];
}

export function formatQuickRunRestartText(result: RestartQuickRunResult): string[] {
  return [
    `Restarted process "${result.name}" (${result.unit})`,
    `  ${formatQuickRunStatusLine(result.process)}`,
  ];
}

export function formatQuickRunDeleteText(result: DeleteQuickRunResult): string[] {
  return [`Deleted process "${result.name}" (${result.unit})`];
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
