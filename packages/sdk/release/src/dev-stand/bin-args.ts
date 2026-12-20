import { isValidLogSinceQuery } from '../host-apps/log-query.ts';
import { DevStandRunnerRefusal } from './contract.ts';

const DEVKIT_DEV_USAGE =
  'Usage: devkit-dev <explain|apply|up|down|restart|status|ready|ports|graph|logs|remove> [options]';

type DevStandCommandName =
  | 'explain'
  | 'apply'
  | 'up'
  | 'down'
  | 'restart'
  | 'status'
  | 'ready'
  | 'ports'
  | 'graph'
  | 'logs'
  | 'remove';

const COMMANDS: ReadonlySet<string> = new Set<DevStandCommandName>([
  'explain',
  'apply',
  'up',
  'down',
  'restart',
  'status',
  'ready',
  'ports',
  'graph',
  'logs',
  'remove',
]);

const ROLE_FILTER_COMMANDS: ReadonlySet<DevStandCommandName> = new Set([
  'up',
  'down',
  'restart',
  'status',
  'ready',
  'ports',
  'logs',
]);

interface ParsedDevkitDevArgs {
  help: boolean;
  command: DevStandCommandName | null;
  profile?: string;
  roles: string[];
  configPath?: string;
  user?: string;
  group?: string;
  allowRoot: boolean;
  bunPath?: string;
  json: boolean;
  syncMemoryPolicy: boolean;
  /** `down --persist`: the roles stay down after a reboot too. */
  persist: boolean;
  apply: boolean;
  noApply: boolean;
  force: boolean;
  follow: boolean;
  lines?: number;
  since?: string;
  match?: string;
  waitSeconds?: number;
}

export function renderDevkitDevHelpText(): string {
  return [
    DEVKIT_DEV_USAGE,
    '',
    'Commands:',
    '  explain              Preview rendered systemd units or launchd plists and start/stop waves',
    '  apply                Reconcile managed units/plists and sync release-memory.json on Linux',
    '  up [role...]         Apply if needed and start roles in dependency order',
    '  down [role...]       Stop roles in reverse dependency order',
    '  restart [role...]    Stop and start roles in dependency order',
    '  status [role...]     Show live supervisor state, SHA-256 drift, and pause holds',
    '  ready [role...]      Say whether the roles are ready and what holds each one (--wait <s>)',
    "  ports [role...]      List the TCP ports each role's processes listen on",
    '  graph                Show dependency conditions, start order and the critical chain',
    '  logs [role...]       Read or follow service logs (journald on Linux, log files on macOS)',
    '  remove               Stop, unload/disable, unlink managed units/plists, and prune policy',
    '                       (every surface and its journal: docs/architecture/dev-stands.md)',
    '',
    'Options:',
    '  --config <path>      Explicit path to devkit.config.ts or devkit.dev.ts',
    '  --profile <name>     Select one declared role profile (plus shared dependencies) on this OS',
    '  --user <name>        Target systemd User= account',
    '  --group <name>       Target systemd Group= name',
    '  --allow-root         Explicitly allow User=root when repository is owned by uid 0',
    '  --bun-path <path>    Explicit absolute path for bare "bun" executable',
    '  --json               Emit machine-readable JSON output',
    '  --sync-memory-policy Fail closed if release-memory.json cannot be synchronized',
    '  --apply              Force unit reconciliation before up/restart',
    '  --no-apply           Skip automatic unit reconciliation before up/restart',
    '  --force              Bypass active heavy-run memory pause guard on up/restart',
    '  --persist            down: keep the roles down after a reboot (up starts them at boot again)',
    '  -f, --follow         Stream live log output (logs only)',
    '  -n, --lines <count>  Number of log lines to read (logs only, default 100)',
    '  --since <window>     Include logs at or after ISO-8601 instant or duration (logs only)',
    '  --match <text>       Filter logs to lines containing literal substring (logs only)',
    '  --wait <seconds>     Ask again until ready or the time is spent (ready only)',
    '  -h, --help           Show this help text',
  ].join('\n');
}

function isCommandName(value: string): value is DevStandCommandName {
  return COMMANDS.has(value);
}

function takeFlagValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index + 1];
  if (value === undefined || value.startsWith('-')) {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      `option ${flag} requires a value\n${DEVKIT_DEV_USAGE}`,
    );
  }
  return value;
}

export function parseDevkitDevArgs(args: readonly string[]): ParsedDevkitDevArgs {
  const parsed: ParsedDevkitDevArgs = {
    help: false,
    command: null,
    roles: [],
    allowRoot: false,
    json: false,
    syncMemoryPolicy: false,
    persist: false,
    apply: false,
    noApply: false,
    force: false,
    follow: false,
  };

  if (args.length === 0) {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      `missing command\n${DEVKIT_DEV_USAGE}`,
    );
  }

  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === undefined) continue;
    if (token === '-h' || token === '--help' || (index === 0 && token === 'help')) {
      parsed.help = true;
      return parsed;
    }
    if (token === '--config') {
      parsed.configPath = takeFlagValue(args, index, token);
      index += 1;
    } else if (token === '--profile') {
      parsed.profile = takeFlagValue(args, index, token);
      index += 1;
    } else if (token === '--user') {
      parsed.user = takeFlagValue(args, index, token);
      index += 1;
    } else if (token === '--group') {
      parsed.group = takeFlagValue(args, index, token);
      index += 1;
    } else if (token === '--bun-path') {
      parsed.bunPath = takeFlagValue(args, index, token);
      index += 1;
    } else if (token === '--allow-root') {
      parsed.allowRoot = true;
    } else if (token === '--json') {
      parsed.json = true;
    } else if (token === '--sync-memory-policy') {
      parsed.syncMemoryPolicy = true;
    } else if (token === '--apply') {
      parsed.apply = true;
    } else if (token === '--no-apply') {
      parsed.noApply = true;
    } else if (token === '--force') {
      parsed.force = true;
    } else if (token === '--persist') {
      parsed.persist = true;
    } else if (token === '--wait') {
      const raw = takeFlagValue(args, index, token);
      index += 1;
      if (!/^\d+$/.test(raw))
        throw new DevStandRunnerRefusal(
          'dev-stand-args-invalid',
          `--wait must be a whole number of seconds: ${raw}`,
        );
      parsed.waitSeconds = Number(raw);
    } else if (token === '-f' || token === '--follow') {
      parsed.follow = true;
    } else if (token === '-n' || token === '--lines') {
      const raw = takeFlagValue(args, index, token);
      index += 1;
      if (!/^\d+$/.test(raw)) {
        throw new DevStandRunnerRefusal(
          'dev-stand-args-invalid',
          `${token} must be a positive integer: ${raw}`,
        );
      }
      parsed.lines = Number(raw);
    } else if (token === '--since') {
      const raw = takeFlagValue(args, index, token);
      index += 1;
      if (!isValidLogSinceQuery(raw)) {
        throw new DevStandRunnerRefusal(
          'dev-stand-args-invalid',
          `--since must be an ISO-8601 timestamp with timezone or compact duration (e.g. 15m, 1h): ${raw}`,
        );
      }
      parsed.since = raw;
    } else if (token === '--match') {
      const raw = takeFlagValue(args, index, token);
      index += 1;
      if (raw.length === 0 || raw.length > 512) {
        throw new DevStandRunnerRefusal(
          'dev-stand-args-invalid',
          '--match must be between 1 and 512 characters',
        );
      }
      parsed.match = raw;
    } else if (token.startsWith('-')) {
      throw new DevStandRunnerRefusal(
        'dev-stand-args-invalid',
        `unknown option: ${token}\n${DEVKIT_DEV_USAGE}`,
      );
    } else if (parsed.command === null) {
      if (!isCommandName(token)) {
        throw new DevStandRunnerRefusal(
          'dev-stand-args-invalid',
          `unknown command: ${token}\n${DEVKIT_DEV_USAGE}`,
        );
      }
      parsed.command = token;
    } else {
      parsed.roles.push(token);
    }
  }

  if (parsed.command === null) {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      `missing command\n${DEVKIT_DEV_USAGE}`,
    );
  }
  if (parsed.apply && parsed.noApply) {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      '--apply and --no-apply cannot be combined',
    );
  }
  if (parsed.profile !== undefined && parsed.command === 'remove') {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      '--profile cannot be combined with remove; remove tears down the stand on this OS',
    );
  }
  if (parsed.roles.length > 0 && !ROLE_FILTER_COMMANDS.has(parsed.command)) {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      `command "${parsed.command}" does not accept role arguments: ${parsed.roles.join(' ')}`,
    );
  }
  if (
    (parsed.follow ||
      parsed.lines !== undefined ||
      parsed.since !== undefined ||
      parsed.match !== undefined) &&
    parsed.command !== 'logs'
  ) {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      '--follow, --lines, --since and --match are only valid with the logs command',
    );
  }
  if (parsed.follow && (parsed.json || parsed.match !== undefined)) {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      '--follow cannot be combined with --json or --match',
    );
  }
  if (parsed.waitSeconds !== undefined && parsed.command !== 'ready') {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      '--wait is only valid with the ready command',
    );
  }
  return parsed;
}
