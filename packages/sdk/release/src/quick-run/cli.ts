import type { StepOutputObserver } from '../../../src/step-output.ts';
import type { AppsControlAction } from '../apps-control/contract.ts';
import { auditedAppsControl } from '../apps-control/journal.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
} from '../dev-stand/host-driver.ts';
import {
  isQuickRunCommand,
  parseQuickRunNamedArgs,
  parseQuickRunStartArgs,
  parseQuickRunUpdateArgs,
} from './cli-args.ts';
import {
  formatQuickRunDeleteText,
  formatQuickRunExportText,
  formatQuickRunListText,
  formatQuickRunRestartText,
  formatQuickRunStartText,
  formatQuickRunStatusLine,
  formatQuickRunStopText,
  renderQuickRunHelpText,
} from './cli-format.ts';
import { QuickRunRefusal } from './contract.ts';
import { exportQuickRun, exportQuickRunProject } from './export.ts';
import {
  deleteQuickRun,
  restartQuickRun,
  startQuickRun,
  stopQuickRun,
} from './lifecycle.ts';
import { logsQuickRun } from './logs.ts';
import { listQuickRuns, statusQuickRun } from './observe.ts';
import { updateQuickRun } from './update.ts';

/** Execute one ad-hoc managed process CLI invocation (`devkit process ...`). */
export async function runQuickRunCli(input: {
  cwd: string;
  args: readonly string[];
  driver?: DevStandHostDriver;
  write?: (line: string) => void;
  program?: string;
  onStepOutput?: StepOutputObserver;
}): Promise<number> {
  const write = input.write ?? ((line: string) => console.log(line));
  const program = input.program ?? 'devkit process';
  const [command, ...rest] = input.args;
  /* `start`, `restart`, `stop` and `remove` are written to the node's application control journal. */
  const audited = <Result>(
    action: AppsControlAction,
    name: string,
    run: () => Promise<Result>,
  ): Promise<Result> =>
    auditedAppsControl(
      {
        stateRoot: (input.driver ?? createDefaultDevStandHostDriver()).stateRoot,
        action,
        surface: 'devkit-process',
        target: {
          kind: 'ad-hoc',
          id: name,
          roles: [],
          units: [],
        },
      },
      run,
      () => ({ outcome: 'ok' }),
    );

  if (
    command === undefined ||
    command === '-h' ||
    command === '--help' ||
    command === 'help'
  ) {
    write(renderQuickRunHelpText(program));
    return command === undefined ? 1 : 0;
  }

  if (!isQuickRunCommand(command)) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `unknown command: ${command}\n${renderQuickRunHelpText(program)}`,
    );
  }

  if (command === 'run' || command === 'start') {
    const parsed = parseQuickRunStartArgs(rest);
    if (parsed.help) {
      write(renderQuickRunHelpText(program));
      return 0;
    }
    const runStart = () =>
      startQuickRun({
        command: parsed.command,
        cwd: parsed.cwd ?? input.cwd,
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        ...(parsed.project !== undefined ? { project: parsed.project } : {}),
        ...(parsed.environment !== undefined ? { environment: parsed.environment } : {}),
        ...(parsed.boot !== undefined ? { boot: parsed.boot } : {}),
        ...(parsed.readinessUrl !== undefined
          ? { readinessUrl: parsed.readinessUrl }
          : {}),
        ...(parsed.dryRun ? { dryRun: true } : {}),
        env: parsed.env,
        ...(parsed.envFile !== undefined ? { envFile: parsed.envFile } : {}),
        ...(parsed.port !== undefined ? { port: parsed.port } : {}),
        ...(parsed.memoryMb !== undefined ? { memoryMb: parsed.memoryMb } : {}),
        ...(parsed.cpuPercent !== undefined ? { cpuPercent: parsed.cpuPercent } : {}),
        ...(parsed.user !== undefined ? { user: parsed.user } : {}),
        ...(parsed.group !== undefined ? { group: parsed.group } : {}),
        allowRoot: parsed.allowRoot,
        ...(parsed.bunPath !== undefined ? { bunPath: parsed.bunPath } : {}),
        ...(parsed.restart !== undefined ? { restart: parsed.restart } : {}),
        ...(parsed.stopTimeoutMs !== undefined
          ? { stopTimeoutMs: parsed.stopTimeoutMs }
          : {}),
        ...(parsed.processType !== undefined ? { processType: parsed.processType } : {}),
        ...(input.driver !== undefined ? { driver: input.driver } : {}),
      });
    const result = parsed.dryRun
      ? await runStart()
      : await audited('start', parsed.name ?? parsed.command.join(' '), runStart);
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatQuickRunStartText(result)) write(line);
    return 0;
  }

  if (command === 'update') {
    const parsed = parseQuickRunUpdateArgs(rest);
    if (parsed.help) {
      write(renderQuickRunHelpText(program));
      return 0;
    }
    if (parsed.name === null) {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        'command "update" requires a process name',
      );
    }
    const targetName = parsed.name;
    const runUpdate = () =>
      updateQuickRun({
        name: targetName,
        ...(Object.keys(parsed.env).length > 0 ? { env: parsed.env } : {}),
        ...(parsed.unsetEnv.length > 0 ? { unsetEnv: parsed.unsetEnv } : {}),
        ...(parsed.envFile !== undefined ? { envFile: parsed.envFile } : {}),
        ...(parsed.port !== undefined ? { port: parsed.port } : {}),
        ...(parsed.memoryMb !== undefined ? { memoryMb: parsed.memoryMb } : {}),
        ...(parsed.cpuPercent !== undefined ? { cpuPercent: parsed.cpuPercent } : {}),
        ...(parsed.restart !== undefined ? { restart: parsed.restart } : {}),
        ...(parsed.stopTimeoutMs !== undefined
          ? { stopTimeoutMs: parsed.stopTimeoutMs }
          : {}),
        ...(parsed.processType !== undefined ? { processType: parsed.processType } : {}),
        ...(parsed.environment !== undefined ? { environment: parsed.environment } : {}),
        ...(parsed.project !== undefined ? { project: parsed.project } : {}),
        ...(parsed.boot !== undefined ? { boot: parsed.boot } : {}),
        ...(parsed.readinessUrl !== undefined
          ? { readinessUrl: parsed.readinessUrl }
          : {}),
        ...(parsed.noRestart ? { noRestart: true } : {}),
        ...(parsed.dryRun ? { dryRun: true } : {}),
        ...(input.driver !== undefined ? { driver: input.driver } : {}),
      });
    const result = parsed.dryRun
      ? await runUpdate()
      : await audited('restart', targetName, runUpdate);
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatQuickRunStartText(result)) write(line);
    return 0;
  }

  const parsed = parseQuickRunNamedArgs(command, rest);
  if (parsed.help) {
    write(renderQuickRunHelpText(program));
    return 0;
  }

  if (command === 'list' || command === 'ls') {
    const entries = await listQuickRuns({
      ...(input.driver !== undefined ? { driver: input.driver } : {}),
    });
    input.onStepOutput?.({
      total: entries.length,
      running: entries.filter((entry) => entry.activeState === 'active').length,
      items: entries.map((entry) => ({
        name: entry.name,
        state: entry.activeState,
      })),
    });
    if (parsed.json) write(JSON.stringify(entries, null, 2));
    else for (const line of formatQuickRunListText(entries)) write(line);
    return 0;
  }

  if (command === 'export') {
    const exported =
      parsed.project !== undefined
        ? await exportQuickRunProject({
            project: parsed.project,
            ...(parsed.outPath !== undefined ? { outPath: parsed.outPath } : {}),
            force: parsed.force,
            ...(parsed.slice !== undefined ? { slice: parsed.slice } : {}),
            ...(input.driver !== undefined ? { driver: input.driver } : {}),
          })
        : await exportQuickRun({
            name: parsed.name ?? '',
            ...(parsed.outPath !== undefined ? { outPath: parsed.outPath } : {}),
            force: parsed.force,
            ...(parsed.slice !== undefined ? { slice: parsed.slice } : {}),
            ...(input.driver !== undefined ? { driver: input.driver } : {}),
          });
    if (parsed.json) write(JSON.stringify(exported, null, 2));
    else for (const line of formatQuickRunExportText(exported)) write(line);
    return 0;
  }

  if (parsed.name === null) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `command "${command}" requires a process name`,
    );
  }
  const name = parsed.name;
  if (command === 'status') {
    const entry = await statusQuickRun({
      name,
      ...(input.driver !== undefined ? { driver: input.driver } : {}),
    });
    if (parsed.json) write(JSON.stringify(entry, null, 2));
    else write(formatQuickRunStatusLine(entry));
    return 0;
  }

  if (command === 'logs') {
    const result = await logsQuickRun({
      name,
      ...(parsed.lines !== undefined ? { lines: parsed.lines } : {}),
      follow: parsed.follow,
      ...(parsed.since !== undefined ? { since: parsed.since } : {}),
      ...(parsed.match !== undefined ? { match: parsed.match } : {}),
      ...(parsed.flush ? { flush: true } : {}),
      ...(input.driver !== undefined ? { driver: input.driver } : {}),
    });
    if (parsed.json) {
      write(JSON.stringify(result, null, 2));
    } else if (result.flushed) {
      write(
        `Flushed log for "${result.name}" (${result.unit}, ${result.flushedBytes ?? 0} bytes cleared)`,
      );
    } else if (!result.followed && result.output.length > 0) {
      write(result.output.trimEnd());
    }
    return result.exitCode;
  }

  if (command === 'restart') {
    const result = await audited('restart', name, () =>
      restartQuickRun({
        name,
        ...(input.driver !== undefined ? { driver: input.driver } : {}),
      }),
    );
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatQuickRunRestartText(result)) write(line);
    return 0;
  }

  if (command === 'stop') {
    const result = await audited('stop', name, () =>
      stopQuickRun({
        name,
        ...(parsed.persist ? { persist: true } : {}),
        ...(input.driver !== undefined ? { driver: input.driver } : {}),
      }),
    );
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatQuickRunStopText(result)) write(line);
    return 0;
  }

  const result = await audited('remove', name, () =>
    deleteQuickRun({
      name,
      ...(input.driver !== undefined ? { driver: input.driver } : {}),
    }),
  );
  if (parsed.json) write(JSON.stringify(result, null, 2));
  else for (const line of formatQuickRunDeleteText(result)) write(line);
  return 0;
}
