import { releaseDeploymentReservations } from '../deployment/reservation-release.ts';
import {
  QUICK_RUN_DEV_HELP_COMMANDS,
  QUICK_RUN_DEV_HELP_USAGE,
  tryDirectQuickRunDispatch,
  tryQuickRunFallbackDispatch,
} from '../quick-run/dev-dispatch.ts';
import {
  formatApplyText,
  formatDownText,
  formatExplainText,
  formatGraphText,
  formatPortsText,
  formatReadyText,
  formatRemoveText,
  formatRestartText,
  formatStatusText,
  formatUpText,
} from './bin-format.ts';
import { DevStandRunnerRefusal } from './contract.ts';
import { loadDevStandDeclaration } from './discover.ts';
import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
} from './host-driver.ts';
import { restartDevStand, upDevStand } from './lifecycle.ts';
import { downDevStand } from './lifecycle-down.ts';
import { logsDevStand, statusDevStand } from './observe.ts';
import { graphDevStand, portsDevStand, readyDevStand } from './overview.ts';
import { applyDevStand, explainDevStand } from './reconcile.ts';
import { removeDevStand } from './remove.ts';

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
  roles: string[];
  configPath?: string;
  user?: string;
  group?: string;
  allowRoot: boolean;
  bunPath?: string;
  json: boolean;
  syncMemoryPolicy: boolean;
  apply: boolean;
  noApply: boolean;
  force: boolean;
  follow: boolean;
  lines?: number;
  waitSeconds?: number;
}

function renderHelpText(): string {
  return [
    DEVKIT_DEV_USAGE,
    QUICK_RUN_DEV_HELP_USAGE,
    '',
    'Commands:',
    '  explain              Preview rendered systemd units, slice, and start/stop waves',
    '  apply                Reconcile managed systemd units and sync release-memory.json',
    '  up [role...]         Apply if needed and start roles in dependency order',
    '  down [role...]       Stop roles in reverse dependency order',
    '  restart [role...]    Stop and start roles in dependency order',
    '  status [role...]     Show live systemd state, SHA-256 unit drift, and pause holds',
    '  ready [role...]      Say whether the roles are ready and what holds each one (--wait <s>)',
    "  ports [role...]      List the TCP ports each role's processes listen on",
    '  graph                Show dependency conditions, start order and the critical chain',
    '  logs [role...]       Read or follow journalctl logs for stand roles',
    '  remove               Stop, disable, unlink managed units, and prune release-memory.json',
    ...QUICK_RUN_DEV_HELP_COMMANDS,
    '',
    'Options:',
    '  --config <path>      Explicit path to devkit.config.ts or devkit.dev.ts',
    '  --user <name>        Target systemd User= account',
    '  --group <name>       Target systemd Group= name',
    '  --allow-root         Explicitly allow User=root when repository is owned by uid 0',
    '  --bun-path <path>    Explicit absolute path for bare "bun" executable',
    '  --json               Emit machine-readable JSON output',
    '  --sync-memory-policy Fail closed if release-memory.json cannot be synchronized',
    '  --apply              Force unit reconciliation before up/restart',
    '  --no-apply           Skip automatic unit reconciliation before up/restart',
    '  --force              Bypass active heavy-run memory pause guard on up/restart',
    '  -f, --follow         Stream live journalctl output (logs only)',
    '  -n, --lines <count>  Number of log lines to read (logs only, default 100)',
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

function parseDevkitDevArgs(args: readonly string[]): ParsedDevkitDevArgs {
  const parsed: ParsedDevkitDevArgs = {
    help: false,
    command: null,
    roles: [],
    allowRoot: false,
    json: false,
    syncMemoryPolicy: false,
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
  if (parsed.roles.length > 0 && !ROLE_FILTER_COMMANDS.has(parsed.command)) {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      `command "${parsed.command}" does not accept role arguments: ${parsed.roles.join(' ')}`,
    );
  }
  if ((parsed.follow || parsed.lines !== undefined) && parsed.command !== 'logs') {
    throw new DevStandRunnerRefusal(
      'dev-stand-args-invalid',
      '--follow and --lines are only valid with the logs command',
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

export async function runDevkitDev(input: {
  cwd: string;
  args: readonly string[];
  driver?: DevStandHostDriver;
  write?: (line: string) => void;
  skipDevkitCheck?: boolean;
  hostSurface?: boolean;
}): Promise<number> {
  const write = input.write ?? ((line: string) => console.log(line));
  const directCode = await tryDirectQuickRunDispatch({
    cwd: input.cwd,
    args: input.args,
    ...(input.driver !== undefined ? { driver: input.driver } : {}),
    write,
  });
  if (directCode !== null) return directCode;

  const parsed = parseDevkitDevArgs(input.args);
  if (parsed.help || parsed.command === null) {
    write(renderHelpText());
    return 0;
  }

  const persistReservations =
    parsed.command === 'apply' || parsed.command === 'up' || parsed.command === 'restart';
  let loaded: Awaited<ReturnType<typeof loadDevStandDeclaration>>;
  try {
    loaded = await loadDevStandDeclaration({
      cwd: input.cwd,
      ...(parsed.configPath !== undefined ? { configPath: parsed.configPath } : {}),
      ...(parsed.bunPath !== undefined ? { bunPath: parsed.bunPath } : {}),
      ...(input.driver?.policyDir !== undefined
        ? { policyDir: input.driver.policyDir }
        : {}),
      ...(input.driver?.stateRoot !== undefined
        ? { stateRoot: input.driver.stateRoot }
        : {}),
      persistReservations,
      ...(input.skipDevkitCheck !== undefined
        ? { skipDevkitCheck: input.skipDevkitCheck }
        : {}),
      ...(input.hostSurface !== undefined ? { hostSurface: input.hostSurface } : {}),
    });
  } catch (error) {
    if (
      error instanceof DevStandRunnerRefusal &&
      error.code === 'dev-stand-declaration-missing'
    ) {
      const fallbackCode = await tryQuickRunFallbackDispatch({
        cwd: input.cwd,
        args: input.args,
        command: parsed.command,
        ...(parsed.configPath !== undefined ? { configPath: parsed.configPath } : {}),
        roles: parsed.roles,
        ...(input.driver !== undefined ? { driver: input.driver } : {}),
        write,
      });
      if (fallbackCode !== null) return fallbackCode;
    }
    throw error;
  }

  const commonIdentity = {
    ...(parsed.user !== undefined ? { user: parsed.user } : {}),
    ...(parsed.group !== undefined ? { group: parsed.group } : {}),
    ...(parsed.allowRoot ? { allowRoot: true } : {}),
    ...(parsed.bunPath !== undefined ? { bunPath: parsed.bunPath } : {}),
    ...(input.driver !== undefined ? { driver: input.driver } : {}),
  };

  if (parsed.command === 'explain') {
    const result = await explainDevStand({
      declaration: loaded.declaration,
      repoRoot: loaded.projectRoot,
      ...commonIdentity,
    });
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatExplainText(result)) write(line);
    return 0;
  }

  if (parsed.command === 'apply') {
    const result = await applyDevStand({
      declaration: loaded.declaration,
      repoRoot: loaded.projectRoot,
      ...commonIdentity,
      syncMemoryPolicy: parsed.syncMemoryPolicy,
    });
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatApplyText(result)) write(line);
    return 0;
  }

  if (parsed.command === 'up') {
    const result = await upDevStand({
      declaration: loaded.declaration,
      repoRoot: loaded.projectRoot,
      ...(parsed.roles.length > 0 ? { roles: parsed.roles } : {}),
      ...commonIdentity,
      apply: parsed.apply,
      noApply: parsed.noApply,
      force: parsed.force,
      syncMemoryPolicy: parsed.syncMemoryPolicy,
    });
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatUpText(result)) write(line);
    return 0;
  }

  if (parsed.command === 'down') {
    const result = await downDevStand({
      declaration: loaded.declaration,
      repoRoot: loaded.projectRoot,
      ...(parsed.roles.length > 0 ? { roles: parsed.roles } : {}),
      ...(input.driver !== undefined ? { driver: input.driver } : {}),
    });
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatDownText(result)) write(line);
    return 0;
  }

  if (parsed.command === 'restart') {
    const result = await restartDevStand({
      declaration: loaded.declaration,
      repoRoot: loaded.projectRoot,
      ...(parsed.roles.length > 0 ? { roles: parsed.roles } : {}),
      ...commonIdentity,
      apply: parsed.apply,
      noApply: parsed.noApply,
      force: parsed.force,
      syncMemoryPolicy: parsed.syncMemoryPolicy,
    });
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatRestartText(result)) write(line);
    return 0;
  }

  if (parsed.command === 'status') {
    const result = await statusDevStand({
      declaration: loaded.declaration,
      repoRoot: loaded.projectRoot,
      ...(parsed.roles.length > 0 ? { roles: parsed.roles } : {}),
      ...commonIdentity,
    });
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else for (const line of formatStatusText(result)) write(line);
    return 0;
  }

  if (
    parsed.command === 'ready' ||
    parsed.command === 'ports' ||
    parsed.command === 'graph'
  ) {
    const driver = input.driver ?? createDefaultDevStandHostDriver();
    const roles = parsed.roles.length > 0 ? { roles: parsed.roles } : {};
    const declaration = loaded.declaration;
    if (parsed.command === 'ready') {
      const result = await readyDevStand({
        declaration,
        driver,
        ...roles,
        ...(parsed.waitSeconds !== undefined
          ? { waitMs: parsed.waitSeconds * 1_000 }
          : {}),
      });
      if (parsed.json) write(JSON.stringify(result, null, 2));
      else for (const line of formatReadyText(result)) write(line);
      return result.ready ? 0 : 1;
    }
    const result =
      parsed.command === 'ports'
        ? await portsDevStand({ declaration, driver, ...roles })
        : await graphDevStand({ declaration, driver });
    if (parsed.json) write(JSON.stringify(result, null, 2));
    else
      for (const line of 'criticalChain' in result
        ? formatGraphText(result)
        : formatPortsText(result))
        write(line);
    return 0;
  }

  if (parsed.command === 'logs') {
    const result = await logsDevStand({
      declaration: loaded.declaration,
      ...(parsed.roles.length > 0 ? { roles: parsed.roles } : {}),
      ...(input.driver !== undefined ? { driver: input.driver } : {}),
      ...(parsed.lines !== undefined ? { lines: parsed.lines } : {}),
      follow: parsed.follow,
    });
    if (!result.followed && result.output.length > 0) {
      write(result.output.trimEnd());
    }
    return result.exitCode;
  }

  const result = await removeDevStand({
    declaration: loaded.declaration,
    repoRoot: loaded.projectRoot,
    ...(input.driver !== undefined ? { driver: input.driver } : {}),
    syncMemoryPolicy: parsed.syncMemoryPolicy,
  });
  if (loaded.fromApp && loaded.developmentIdentity !== undefined) {
    const stateRoot =
      input.driver?.stateRoot ?? createDefaultDevStandHostDriver().stateRoot;
    await releaseDeploymentReservations({
      stateRoot,
      identity: loaded.developmentIdentity,
    });
  }
  if (parsed.json) write(JSON.stringify(result, null, 2));
  else for (const line of formatRemoveText(result)) write(line);
  return 0;
}
