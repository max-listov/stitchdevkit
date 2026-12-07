import { DevStandRunnerRefusal } from './contract.ts';
import { loadDevStandDeclaration } from './discover.ts';
import type { DevStandHostDriver } from './host-driver.ts';
import {
  type DownDevStandResult,
  downDevStand,
  type RestartDevStandResult,
  restartDevStand,
  type UpDevStandResult,
  upDevStand,
} from './lifecycle.ts';
import { type DevStandStatusResult, logsDevStand, statusDevStand } from './observe.ts';
import {
  type ApplyDevStandResult,
  applyDevStand,
  type ExplainDevStandResult,
  explainDevStand,
  type RemoveDevStandResult,
  removeDevStand,
} from './reconcile.ts';

const DEVKIT_DEV_USAGE =
  'Usage: devkit-dev <explain|apply|up|down|restart|status|logs|remove> [options]';

type DevStandCommandName =
  | 'explain'
  | 'apply'
  | 'up'
  | 'down'
  | 'restart'
  | 'status'
  | 'logs'
  | 'remove';

const COMMANDS: ReadonlySet<string> = new Set<DevStandCommandName>([
  'explain',
  'apply',
  'up',
  'down',
  'restart',
  'status',
  'logs',
  'remove',
]);

const ROLE_FILTER_COMMANDS: ReadonlySet<DevStandCommandName> = new Set([
  'up',
  'down',
  'restart',
  'status',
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
}

function renderHelpText(): string {
  return [
    DEVKIT_DEV_USAGE,
    '',
    'Commands:',
    '  explain              Preview rendered systemd units, slice, and start/stop waves',
    '  apply                Reconcile managed systemd units and sync release-memory.json',
    '  up [role...]         Apply if needed and start roles in dependency order',
    '  down [role...]       Stop roles in reverse dependency order',
    '  restart [role...]    Stop and start roles in dependency order',
    '  status [role...]     Show live systemd state, SHA-256 unit drift, and pause holds',
    '  logs [role...]       Read or follow journalctl logs for stand roles',
    '  remove               Stop, disable, unlink managed units, and prune release-memory.json',
    '',
    'Options:',
    '  --config <path>      Explicit path to devkit.dev.ts',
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
  return parsed;
}

function formatExplainText(result: ExplainDevStandResult): string[] {
  const lines: string[] = [
    `DEV stand: ${result.plan.id} (${result.plan.repoRoot})`,
    `Identity: User=${result.plan.user} Group=${result.plan.group}`,
    `Slice: ${result.plan.slice.unit}`,
    `Start waves: ${result.startWaves.map((wave) => `[${wave.join(', ')}]`).join(' -> ')}`,
    `Stop waves: ${result.stopWaves.map((wave) => `[${wave.join(', ')}]`).join(' -> ')}`,
  ];
  for (const unit of result.plan.units) {
    lines.push(
      '',
      `--- ${unit.unit} (${unit.roleId}, sha256=${unit.contentSha256.slice(0, 12)}) ---`,
    );
    lines.push(unit.contents.trimEnd());
  }
  return lines;
}

function formatApplyText(result: ApplyDevStandResult): string[] {
  const lines: string[] = [
    `Applied DEV stand "${result.id}" (${result.repoRoot})`,
    `  slice ${result.slice.unit}: ${result.slice.action}`,
  ];
  for (const unit of result.units) {
    lines.push(`  unit ${unit.unit} (${unit.roleId}): ${unit.action}`);
  }
  lines.push(`  release-memory.json: ${result.memoryPolicy.status}`);
  for (const warning of result.warnings) lines.push(`  warning: ${warning}`);
  return lines;
}

function formatUpText(result: UpDevStandResult): string[] {
  const lines: string[] = [`Started DEV stand "${result.id}"`];
  for (const [index, wave] of result.startedWaves.entries()) {
    lines.push(`  wave ${index + 1}: ${wave.join(', ')}`);
  }
  for (const warning of result.warnings) lines.push(`  warning: ${warning}`);
  return lines;
}

function formatDownText(result: DownDevStandResult): string[] {
  const lines: string[] = [`Stopped DEV stand "${result.id}"`];
  for (const [index, wave] of result.stoppedWaves.entries()) {
    lines.push(`  wave ${index + 1}: ${wave.join(', ')}`);
  }
  if (result.alreadyStoppedUnits.length > 0) {
    lines.push(`  already stopped: ${result.alreadyStoppedUnits.join(', ')}`);
  }
  return lines;
}

function formatRestartText(result: RestartDevStandResult): string[] {
  return [...formatDownText(result.down), ...formatUpText(result.up)];
}

function formatStatusText(result: DevStandStatusResult): string[] {
  const lines: string[] = [
    `DEV stand: ${result.id} (${result.repoRoot}, slice=${result.slice})`,
  ];
  for (const role of result.roles) {
    const pid = role.mainPid !== null ? ` pid=${role.mainPid}` : '';
    const mem =
      role.memoryCurrentBytes !== null
        ? ` mem=${Math.round(role.memoryCurrentBytes / (1024 * 1024))}MiB`
        : '';
    const pause =
      role.pausedByRun !== null
        ? ` PAUSED(pid=${role.pausedByRun.pid}${role.pausedByRun.label ? ` ${role.pausedByRun.label}` : ''})`
        : '';
    lines.push(
      `  ${role.roleId} (${role.unit}): ${role.activeState}/${role.subState} file=${role.unitFileState}${pid}${mem}${pause}`,
    );
  }
  for (const stale of result.staleUnits) {
    lines.push(`  stale: ${stale.unit} (role=${stale.roleId})`);
  }
  return lines;
}

function formatRemoveText(result: RemoveDevStandResult): string[] {
  const lines: string[] = [`Removed DEV stand "${result.id}" (${result.repoRoot})`];
  if (result.removedUnits.length > 0) {
    lines.push(`  removed: ${result.removedUnits.join(', ')}`);
  }
  if (result.alreadyAbsentUnits.length > 0) {
    lines.push(`  already absent: ${result.alreadyAbsentUnits.join(', ')}`);
  }
  lines.push(`  release-memory.json: ${result.memoryPolicy.status}`);
  for (const warning of result.warnings) lines.push(`  warning: ${warning}`);
  return lines;
}

/** Execute one `devkit-dev` CLI invocation against a discovered repository declaration. */
export async function runDevkitDev(input: {
  cwd: string;
  args: readonly string[];
  driver?: DevStandHostDriver;
  write?: (line: string) => void;
  skipDevkitCheck?: boolean;
  hostSurface?: boolean;
}): Promise<number> {
  const write = input.write ?? ((line: string) => console.log(line));
  const parsed = parseDevkitDevArgs(input.args);
  if (parsed.help || parsed.command === null) {
    write(renderHelpText());
    return 0;
  }

  const loaded = await loadDevStandDeclaration({
    cwd: input.cwd,
    ...(parsed.configPath !== undefined ? { configPath: parsed.configPath } : {}),
    ...(parsed.bunPath !== undefined ? { bunPath: parsed.bunPath } : {}),
    ...(input.driver?.policyDir !== undefined
      ? { policyDir: input.driver.policyDir }
      : {}),
    ...(input.skipDevkitCheck !== undefined
      ? { skipDevkitCheck: input.skipDevkitCheck }
      : {}),
    ...(input.hostSurface !== undefined ? { hostSurface: input.hostSurface } : {}),
  });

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
  if (parsed.json) write(JSON.stringify(result, null, 2));
  else for (const line of formatRemoveText(result)) write(line);
  return 0;
}
