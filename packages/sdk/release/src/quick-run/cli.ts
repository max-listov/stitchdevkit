import type { AppsControlAction } from '../apps-control/contract.ts';
import { auditedAppsControl } from '../apps-control/journal.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
} from '../dev-stand/host-driver.ts';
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
import {
  assertQuickRunProcessType,
  assertQuickRunStopTimeoutMs,
  MAX_QUICK_RUN_STOP_TIMEOUT_MS,
  parseQuickRunEnvAssignment,
  type QuickRunProcessType,
  QuickRunRefusal,
  type QuickRunRestartPolicy,
  QuickRunRestartPolicySchema,
} from './contract.ts';
import { exportQuickRun } from './export.ts';
import {
  deleteQuickRun,
  restartQuickRun,
  startQuickRun,
  stopQuickRun,
} from './lifecycle.ts';
import { listQuickRuns, logsQuickRun, statusQuickRun } from './observe.ts';

type QuickRunCommandName =
  | 'run'
  | 'start'
  | 'list'
  | 'ls'
  | 'status'
  | 'logs'
  | 'restart'
  | 'stop'
  | 'delete'
  | 'remove'
  | 'export';

const QUICK_RUN_COMMANDS: ReadonlySet<string> = new Set<QuickRunCommandName>([
  'run',
  'start',
  'list',
  'ls',
  'status',
  'logs',
  'restart',
  'stop',
  'delete',
  'remove',
  'export',
]);

function isQuickRunCommand(value: string): value is QuickRunCommandName {
  return QUICK_RUN_COMMANDS.has(value);
}

function takeValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith('-')) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `option ${flag} requires a value`,
    );
  }
  return value;
}

function parsePositiveIntOption(raw: string, flag: string, max: number): number {
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `${flag} must be a positive integer: ${raw}`,
    );
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `${flag} must be between 1 and ${max}: ${raw}`,
    );
  }
  return value;
}

interface ParsedRunArgs {
  help: boolean;
  name?: string;
  cwd?: string;
  env: Record<string, string>;
  envFile?: string;
  port?: number;
  memoryMb?: number;
  cpuPercent?: number;
  user?: string;
  group?: string;
  allowRoot: boolean;
  bunPath?: string;
  restart?: QuickRunRestartPolicy;
  stopTimeoutMs?: number;
  processType?: QuickRunProcessType;
  json: boolean;
  command: string[];
}

function parseRunArgs(args: readonly string[]): ParsedRunArgs {
  const parsed: ParsedRunArgs = {
    help: false,
    env: {},
    allowRoot: false,
    json: false,
    command: [],
  };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) continue;
    if (token === '--') {
      parsed.command.push(...args.slice(index + 1));
      break;
    }
    if (!token.startsWith('-')) {
      parsed.command.push(...args.slice(index));
      break;
    }
    if (token === '-h' || token === '--help') {
      parsed.help = true;
      return parsed;
    }
    if (token === '--name') {
      parsed.name = takeValue(args, index, token);
      index += 1;
    } else if (token === '--cwd') {
      parsed.cwd = takeValue(args, index, token);
      index += 1;
    } else if (token === '--env') {
      const [key, value] = parseQuickRunEnvAssignment(takeValue(args, index, token));
      parsed.env[key] = value;
      index += 1;
    } else if (token === '--env-file') {
      parsed.envFile = takeValue(args, index, token);
      index += 1;
    } else if (token === '--port') {
      parsed.port = parsePositiveIntOption(takeValue(args, index, token), token, 65_535);
      index += 1;
    } else if (token === '--memory-mb') {
      parsed.memoryMb = parsePositiveIntOption(
        takeValue(args, index, token),
        token,
        262_144,
      );
      index += 1;
    } else if (token === '--cpu-percent') {
      parsed.cpuPercent = parsePositiveIntOption(
        takeValue(args, index, token),
        token,
        6_400,
      );
      index += 1;
    } else if (token === '--user') {
      parsed.user = takeValue(args, index, token);
      index += 1;
    } else if (token === '--group') {
      parsed.group = takeValue(args, index, token);
      index += 1;
    } else if (token === '--allow-root') {
      parsed.allowRoot = true;
    } else if (token === '--bun-path') {
      parsed.bunPath = takeValue(args, index, token);
      index += 1;
    } else if (token === '--restart') {
      const raw = takeValue(args, index, token);
      const checked = QuickRunRestartPolicySchema.safeParse(raw);
      if (!checked.success) {
        throw new QuickRunRefusal(
          'quick-run-args-invalid',
          `--restart must be on-failure, always, or no: ${raw}`,
        );
      }
      parsed.restart = checked.data;
      index += 1;
    } else if (token === '--stop-timeout-ms') {
      const value = parsePositiveIntOption(
        takeValue(args, index, token),
        token,
        MAX_QUICK_RUN_STOP_TIMEOUT_MS,
      );
      parsed.stopTimeoutMs = assertQuickRunStopTimeoutMs(value);
      index += 1;
    } else if (token === '--process-type') {
      parsed.processType = assertQuickRunProcessType(takeValue(args, index, token));
      index += 1;
    } else if (token === '--json') {
      parsed.json = true;
    } else {
      throw new QuickRunRefusal('quick-run-args-invalid', `unknown option: ${token}`);
    }
  }
  return parsed;
}

interface ParsedNamedCommandArgs {
  help: boolean;
  name: string | null;
  json: boolean;
  follow: boolean;
  lines?: number;
  outPath?: string;
  force: boolean;
  slice?: string;
}

function parseNamedCommandArgs(
  command: QuickRunCommandName,
  args: readonly string[],
): ParsedNamedCommandArgs {
  const parsed: ParsedNamedCommandArgs = {
    help: false,
    name: null,
    json: false,
    follow: false,
    force: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) continue;
    if (token === '-h' || token === '--help') {
      parsed.help = true;
      return parsed;
    }
    if (token === '--json') {
      parsed.json = true;
    } else if (token === '--name') {
      parsed.name = takeValue(args, index, token);
      index += 1;
    } else if ((token === '-f' || token === '--follow') && command === 'logs') {
      parsed.follow = true;
    } else if ((token === '-n' || token === '--lines') && command === 'logs') {
      parsed.lines = parsePositiveIntOption(takeValue(args, index, token), token, 10_000);
      index += 1;
    } else if (token === '--out' && command === 'export') {
      parsed.outPath = takeValue(args, index, token);
      index += 1;
    } else if (token === '--force' && command === 'export') {
      parsed.force = true;
    } else if (token === '--slice' && command === 'export') {
      parsed.slice = takeValue(args, index, token);
      index += 1;
    } else if (token.startsWith('-')) {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        `unknown option for ${command}: ${token}`,
      );
    } else if (parsed.name === null) {
      parsed.name = token;
    } else {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        `unexpected extra argument for ${command}: ${token}`,
      );
    }
  }
  if (command !== 'list' && command !== 'ls' && parsed.name === null) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `command "${command}" requires a process name`,
    );
  }
  if ((command === 'list' || command === 'ls') && parsed.name !== null) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `command "${command}" does not accept a process name: ${parsed.name}`,
    );
  }
  return parsed;
}

/** Execute one quick-run CLI invocation (`devkit process ...` or `devkit-dev run ...`). */
export async function runQuickRunCli(input: {
  cwd: string;
  args: readonly string[];
  driver?: DevStandHostDriver;
  write?: (line: string) => void;
  program?: string;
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
        surface: 'quick-run',
        target: {
          kind: 'quick-run',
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
    const parsed = parseRunArgs(rest);
    if (parsed.help) {
      write(renderQuickRunHelpText(program));
      return 0;
    }
    const result = await audited('start', parsed.name ?? parsed.command.join(' '), () =>
      startQuickRun({
        command: parsed.command,
        cwd: parsed.cwd ?? input.cwd,
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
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
      }),
    );
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatQuickRunStartText(result)) write(line);
    return 0;
  }

  const parsed = parseNamedCommandArgs(command, rest);
  if (parsed.help) {
    write(renderQuickRunHelpText(program));
    return 0;
  }

  if (command === 'list' || command === 'ls') {
    const entries = await listQuickRuns({
      ...(input.driver !== undefined ? { driver: input.driver } : {}),
    });
    if (parsed.json) write(JSON.stringify(entries, null, 2));
    else for (const line of formatQuickRunListText(entries)) write(line);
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
      ...(input.driver !== undefined ? { driver: input.driver } : {}),
    });
    if (!result.followed && result.output.length > 0) write(result.output.trimEnd());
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
        ...(input.driver !== undefined ? { driver: input.driver } : {}),
      }),
    );
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatQuickRunStopText(result)) write(line);
    return 0;
  }

  if (command === 'delete' || command === 'remove') {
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

  const exported = await exportQuickRun({
    name,
    ...(parsed.outPath !== undefined ? { outPath: parsed.outPath } : {}),
    force: parsed.force,
    ...(parsed.slice !== undefined ? { slice: parsed.slice } : {}),
    ...(input.driver !== undefined ? { driver: input.driver } : {}),
  });
  if (parsed.json) write(JSON.stringify(exported, null, 2));
  else for (const line of formatQuickRunExportText(exported)) write(line);
  return 0;
}
