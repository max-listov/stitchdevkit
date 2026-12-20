import type { DevStandBootPolicy } from '../dev-stand/platform-schemas.ts';
import {
  assertQuickRunBootPolicy,
  assertQuickRunEnvironment,
  assertQuickRunEnvKey,
  assertQuickRunProcessType,
  assertQuickRunProject,
  assertQuickRunReadinessUrl,
  assertQuickRunStopTimeoutMs,
  MAX_QUICK_RUN_STOP_TIMEOUT_MS,
  parseQuickRunEnvAssignment,
  type QuickRunProcessType,
  QuickRunRefusal,
  type QuickRunRestartPolicy,
  QuickRunRestartPolicySchema,
} from './contract.ts';

/** Supported `devkit process` subcommand verbs. */
export type QuickRunCommandName =
  | 'run'
  | 'start'
  | 'update'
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
  'update',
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

/** Type guard for `devkit process` subcommands. */
export function isQuickRunCommand(value: string): value is QuickRunCommandName {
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

function parseRestartOption(raw: string): QuickRunRestartPolicy {
  const checked = QuickRunRestartPolicySchema.safeParse(raw);
  if (!checked.success) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      `--restart must be on-failure, always, or no: ${raw}`,
    );
  }
  return checked.data;
}

/** Parsed options for `devkit process run` / `start`. */
export interface ParsedRunArgs {
  help: boolean;
  name?: string;
  project?: string;
  environment?: string;
  boot?: DevStandBootPolicy;
  readinessUrl?: string;
  dryRun: boolean;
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

/** Parse flags and positional command vector for `devkit process run` / `start`. */
export function parseQuickRunStartArgs(args: readonly string[]): ParsedRunArgs {
  const parsed: ParsedRunArgs = {
    help: false,
    dryRun: false,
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
    } else if (token === '--project') {
      parsed.project = assertQuickRunProject(takeValue(args, index, token));
      index += 1;
    } else if (token === '--environment') {
      parsed.environment = assertQuickRunEnvironment(takeValue(args, index, token));
      index += 1;
    } else if (token === '--no-boot') {
      parsed.boot = 'manual';
    } else if (token === '--boot') {
      parsed.boot = assertQuickRunBootPolicy(takeValue(args, index, token));
      index += 1;
    } else if (token === '--readiness') {
      parsed.readinessUrl = assertQuickRunReadinessUrl(takeValue(args, index, token));
      index += 1;
    } else if (token === '--dry-run') {
      parsed.dryRun = true;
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
      parsed.restart = parseRestartOption(takeValue(args, index, token));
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

/** Parsed options for `devkit process update <name>`. */
export interface ParsedUpdateArgs {
  help: boolean;
  name: string | null;
  env: Record<string, string>;
  unsetEnv: string[];
  envFile?: string | null;
  port?: number | null;
  memoryMb?: number;
  cpuPercent?: number;
  restart?: QuickRunRestartPolicy;
  stopTimeoutMs?: number;
  processType?: QuickRunProcessType | null;
  environment?: string;
  project?: string | null;
  boot?: DevStandBootPolicy;
  readinessUrl?: string | null;
  noRestart: boolean;
  dryRun: boolean;
  json: boolean;
}

/** Parse flags and target process name for `devkit process update <name>`. */
export function parseQuickRunUpdateArgs(args: readonly string[]): ParsedUpdateArgs {
  const parsed: ParsedUpdateArgs = {
    help: false,
    name: null,
    env: {},
    unsetEnv: [],
    noRestart: false,
    dryRun: false,
    json: false,
  };
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) continue;
    if (token === '-h' || token === '--help') {
      parsed.help = true;
      return parsed;
    }
    if (token === '--name') {
      parsed.name = takeValue(args, index, token);
      index += 1;
    } else if (token === '--env') {
      const [key, value] = parseQuickRunEnvAssignment(takeValue(args, index, token));
      parsed.env[key] = value;
      index += 1;
    } else if (token === '--unset-env') {
      parsed.unsetEnv.push(assertQuickRunEnvKey(takeValue(args, index, token)));
      index += 1;
    } else if (token === '--env-file') {
      parsed.envFile = takeValue(args, index, token);
      index += 1;
    } else if (token === '--clear-env-file') {
      parsed.envFile = null;
    } else if (token === '--port') {
      parsed.port = parsePositiveIntOption(takeValue(args, index, token), token, 65_535);
      index += 1;
    } else if (token === '--clear-port') {
      parsed.port = null;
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
    } else if (token === '--restart') {
      parsed.restart = parseRestartOption(takeValue(args, index, token));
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
    } else if (token === '--clear-process-type') {
      parsed.processType = null;
    } else if (token === '--environment') {
      parsed.environment = assertQuickRunEnvironment(takeValue(args, index, token));
      index += 1;
    } else if (token === '--project') {
      parsed.project = assertQuickRunProject(takeValue(args, index, token));
      index += 1;
    } else if (token === '--clear-project') {
      parsed.project = null;
    } else if (token === '--no-boot') {
      parsed.boot = 'manual';
    } else if (token === '--boot') {
      parsed.boot = assertQuickRunBootPolicy(takeValue(args, index, token));
      index += 1;
    } else if (token === '--readiness') {
      parsed.readinessUrl = assertQuickRunReadinessUrl(takeValue(args, index, token));
      index += 1;
    } else if (token === '--clear-readiness') {
      parsed.readinessUrl = null;
    } else if (token === '--no-restart') {
      parsed.noRestart = true;
    } else if (token === '--dry-run') {
      parsed.dryRun = true;
    } else if (token === '--json') {
      parsed.json = true;
    } else if (token.startsWith('-')) {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        `unknown option for update: ${token}`,
      );
    } else if (parsed.name === null) {
      parsed.name = token;
    } else {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        `unexpected extra argument for update: ${token}`,
      );
    }
  }
  if (parsed.name === null) {
    throw new QuickRunRefusal(
      'quick-run-args-invalid',
      'command "update" requires a process name',
    );
  }
  return parsed;
}

/** Parsed options for named `devkit process` subcommands (`list`, `status`, `logs`, `restart`, `stop`, `delete`, `export`). */
export interface ParsedNamedCommandArgs {
  help: boolean;
  name: string | null;
  project?: string;
  json: boolean;
  follow: boolean;
  lines?: number;
  since?: string;
  match?: string;
  flush: boolean;
  persist: boolean;
  outPath?: string;
  force: boolean;
  slice?: string;
}

/** Parse flags and target argument for named `devkit process` subcommands. */
export function parseQuickRunNamedArgs(
  command: QuickRunCommandName,
  args: readonly string[],
): ParsedNamedCommandArgs {
  const parsed: ParsedNamedCommandArgs = {
    help: false,
    name: null,
    json: false,
    follow: false,
    flush: false,
    persist: false,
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
    } else if (token === '--persist' && command === 'stop') {
      parsed.persist = true;
    } else if ((token === '-f' || token === '--follow') && command === 'logs') {
      parsed.follow = true;
    } else if ((token === '-n' || token === '--lines') && command === 'logs') {
      parsed.lines = parsePositiveIntOption(takeValue(args, index, token), token, 10_000);
      index += 1;
    } else if (token === '--since' && command === 'logs') {
      parsed.since = takeValue(args, index, token);
      index += 1;
    } else if (token === '--match' && command === 'logs') {
      parsed.match = takeValue(args, index, token);
      index += 1;
    } else if (token === '--flush' && command === 'logs') {
      parsed.flush = true;
    } else if (token === '--project' && command === 'export') {
      parsed.project = assertQuickRunProject(takeValue(args, index, token));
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
  if (command === 'export') {
    if (parsed.project !== undefined && parsed.name !== null) {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        'export accepts either a process <name> or --project <id>, not both',
      );
    }
    if (parsed.project === undefined && parsed.name === null) {
      throw new QuickRunRefusal(
        'quick-run-args-invalid',
        'command "export" requires a process name or --project <id>',
      );
    }
    return parsed;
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
