import path from 'node:path';
import type { runFiniteCommand } from '../../../../src/index.ts';
import type { RuntimePlatformOwner } from '../../contract/runtime-attribution.ts';
import { hostOutputText, RUNTIME_HOST_OUTPUT_MAX_BYTES } from '../logs/host-output.ts';
import type { ObservedTargetSighting } from '../target/observed-targets.ts';
import type { PlatformPackageOwner } from './platform-ownership.ts';
import { runtimeProgramPath } from './program-path.ts';

/*
 * Every property that runs a program. A runtime unit is the platform's, and a
 * transient unit lies inside a declared `programRoot`, only when each of them
 * does, so all of them are asked, not only `ExecStart`.
 */
const COMMAND_PROPERTIES: ReadonlySet<string> = new Set([
  'ExecCondition',
  'ExecStartPre',
  'ExecStart',
  'ExecStartPost',
  'ExecReload',
  'ExecStop',
  'ExecStopPost',
]);

const KNOWN_EXEC_FIELD_TAIL =
  /(?: ; ignore_errors=[^;]*(?: ; (?:start_time|stop_time|pid|code|status)=[^;]*)*(?: ;)?| ;)$/;

type ShownCommand = { path: string; argv: string[] };
type ShownUnit = {
  fragment?: string;
  pidFile?: string;
  workingDirectory?: string;
  program?: string;
  transient: boolean;
  slice?: string;
  commands: ShownCommand[];
  unparsedCommands: boolean;
};

/**
 * Resolve the effective program of a systemd command, ignoring a custom `argv[0]`.
 *
 * `systemctl show` always prints the process's `argv[0]` first in `argv[]=`, and
 * systemd's `@` prefix lets a caller set `argv[0]` independently of `path`.
 * Replacing `argv[0]` with `command.path` guarantees an interpreter's real first
 * argument (`argv[1]`) is inspected instead of a spoofed `argv[0]`.
 */
function systemdCommandProgram(command: ShownCommand): string {
  return runtimeProgramPath(command.path, [command.path, ...command.argv.slice(1)]);
}

/**
 * Parse one `Exec*` property line as `systemctl show` prints it:
 * `{ path=/usr/sbin/netplan ; argv[]=/usr/sbin/netplan apply ; ignore_errors=no ; … }`.
 *
 * Non-empty entries that do not match this structure mark `unparsed: true` so
 * generator ownership and transient `programRoot` checks fail closed instead of
 * silently skipping a command with spaces or unexpected quoting.
 */
function shownCommands(value: string): { commands: ShownCommand[]; unparsed: boolean } {
  const trimmed = value.trim();
  if (trimmed.length === 0) return { commands: [], unparsed: false };
  const commands: ShownCommand[] = [];
  const blocks = trimmed.split(/(?<=\})\s+(?=\{)/);
  let unparsed = false;
  for (const rawBlock of blocks) {
    const block = rawBlock.trim();
    if (!block.startsWith('{ path=') || !block.endsWith('}')) {
      unparsed = true;
      continue;
    }
    const inner = block.slice('{ path='.length, -1).trimEnd();
    const argvAt = inner.indexOf(' ; argv[]=');
    if (argvAt === -1) {
      unparsed = true;
      continue;
    }
    const program = inner.slice(0, argvAt);
    if (program.length === 0) {
      unparsed = true;
      continue;
    }
    const afterArgv = inner.slice(argvAt + ' ; argv[]='.length);
    const tailMatch = KNOWN_EXEC_FIELD_TAIL.exec(afterArgv);
    if (tailMatch === null) {
      unparsed = true;
      continue;
    }
    const argvText = afterArgv.slice(0, tailMatch.index);
    commands.push({
      path: program,
      argv: argvText.trim().split(/\s+/).filter(Boolean),
    });
  }
  return { commands, unparsed: unparsed || commands.length === 0 };
}

/** Read by name and block, the same way `observe` reads a single unit. */
export function parseShownUnits(stdout: string): Map<string, ShownUnit> {
  const units = new Map<string, ShownUnit>();
  for (const block of stdout.split(/\n\s*\n/)) {
    let id: string | undefined;
    const unit: ShownUnit = {
      transient: false,
      commands: [],
      unparsedCommands: false,
    };
    for (const line of block.split('\n')) {
      const at = line.indexOf('=');
      if (at === -1) continue;
      const key = line.slice(0, at);
      const value = line.slice(at + 1);
      if (key === 'Id') id = value;
      else if (key === 'FragmentPath' && value) unit.fragment = value;
      else if (key === 'PIDFile' && value) unit.pidFile = value;
      else if (key === 'WorkingDirectory' && value.startsWith('/'))
        unit.workingDirectory = value;
      else if (key === 'Transient') unit.transient = value === 'yes';
      else if (key === 'Slice' && value) unit.slice = value;
      else if (key === 'ExecStart') {
        const parsed = shownCommands(value);
        if (parsed.unparsed) unit.unparsedCommands = true;
        const start = parsed.commands[0];
        if (start && unit.program === undefined)
          unit.program = systemdCommandProgram(start);
        unit.commands.push(...parsed.commands);
      } else if (COMMAND_PROPERTIES.has(key)) {
        const parsed = shownCommands(value);
        if (parsed.unparsed) unit.unparsedCommands = true;
        unit.commands.push(...parsed.commands);
      }
    }
    if (id) units.set(id, unit);
  }
  return units;
}

/**
 * Written under `/run/systemd` for this boot, and not by `systemd-run`.
 *
 * `/run` is empty at every boot and refilled by generators — netplan writes its
 * `netplan-ovs-cleanup.service` there, and no package owns that file because no
 * package ships it. A transient unit is a caller's command wrapped at run time,
 * which is exactly a product, so its directory is not one of these.
 */
function runtimeFragment(fragment: string): boolean {
  return (
    fragment.startsWith('/run/systemd/') &&
    !fragment.startsWith('/run/systemd/transient/')
  );
}

/* Every file a runtime unit's commands name: the programs and any absolute argument. */
function commandFiles(unit: ShownUnit): string[] {
  return unit.commands.flatMap((command) => [
    command.path,
    ...command.argv.slice(1).filter((argument) => path.isAbsolute(argument)),
  ]);
}

/**
 * Resolve every program a transient unit executes for `programRoot` matching.
 *
 * Direct executables check their own path. When a command invokes a known
 * interpreter with an absolute script argument, the interpreter path is trusted
 * outside `programRoot` only if the OS package database owns that interpreter
 * binary; otherwise both the interpreter and the script path must lie inside
 * `programRoot`, preventing a rogue binary named like a shell or runtime from
 * spoofing a script argument. Any unparsed `Exec*` line fails closed (`[]`).
 */
function transientPrograms(
  unit: ShownUnit,
  owners: ReadonlyMap<string, RuntimePlatformOwner>,
): string[] {
  if (unit.unparsedCommands || unit.commands.length === 0) return [];
  const programs: string[] = [];
  for (const command of unit.commands) {
    const resolved = systemdCommandProgram(command);
    if (resolved === command.path) {
      programs.push(command.path);
    } else if (owners.has(command.path)) {
      programs.push(resolved);
    } else {
      programs.push(command.path, resolved);
    }
  }
  return programs;
}

/**
 * The unit `pm2 startup` writes to bring a PM2 home back after a reboot.
 *
 * Recognised by what it does rather than by its name: its PID file is the daemon
 * PID file inside a PM2 home this node enumerates, and it runs `pm2 resurrect`. A
 * unit named `pm2-root.service` that does anything else stays unknown.
 */
function pm2Startup(unit: ShownUnit, pm2Homes: readonly string[]): boolean {
  if (unit.pidFile === undefined) return false;
  if (!pm2Homes.some((home) => path.join(home, 'pm2.pid') === unit.pidFile)) return false;
  return unit.commands.some(
    (command) =>
      path.basename(command.path) === 'pm2' &&
      command.argv.slice(1).includes('resurrect'),
  );
}

function platformOf(
  unit: ShownUnit,
  owners: ReadonlyMap<string, RuntimePlatformOwner>,
  pm2Homes: readonly string[],
): RuntimePlatformOwner | undefined {
  if (unit.transient) return undefined;
  const fragment = unit.fragment;
  if (fragment === undefined) return undefined;
  const packaged = owners.get(fragment);
  if (packaged) return packaged;
  if (unit.unparsedCommands) return undefined;
  if (pm2Startup(unit, pm2Homes))
    return { evidence: 'pm2-startup', packages: ['pm2'], path: fragment };
  if (!runtimeFragment(fragment) || unit.commands.length === 0) return undefined;
  const packages = new Set<string>();
  for (const file of commandFiles(unit)) {
    const owner = owners.get(file);
    if (!owner) return undefined;
    for (const name of owner.packages) packages.add(name);
  }
  return {
    evidence: 'dpkg-runtime-unit',
    packages: [...packages].sort().slice(0, 16),
    path: fragment,
  };
}

/**
 * The unit files behind a systemd listing, and whose they are.
 *
 * Two batched questions for the whole page: systemd says which file each unit was
 * loaded from, whether it is transient, its slice and what it runs; the package
 * database says whose those files are. A unit file a package shipped is that
 * package's. A unit a generator wrote under `/run/systemd` has no package behind
 * its file, so the question moves to what it runs. The unit `pm2 startup` wrote
 * belongs to the PM2 home it resurrects. A transient unit carries its slice and
 * resolved command programs for declared transient matching and never becomes
 * platform. Anything else has no evidence and stays as it was. Either question
 * failing costs the evidence, never the listing.
 */
export async function withPackageOwners(input: {
  command: typeof runFiniteCommand;
  systemctl?: string;
  owner?: PlatformPackageOwner | undefined;
  targets: ObservedTargetSighting[];
  /** The PM2 homes this node enumerates; a startup unit of any other is not recognised. */
  pm2Homes?: readonly string[];
  signal: AbortSignal;
}): Promise<ObservedTargetSighting[]> {
  if (input.targets.length === 0) return input.targets;
  try {
    const shown = await input.command({
      argv: [
        input.systemctl ?? '/usr/bin/systemctl',
        '--system',
        'show',
        `--property=Id,FragmentPath,PIDFile,WorkingDirectory,Transient,Slice,${[...COMMAND_PROPERTIES].join(',')}`,
        '--',
        ...input.targets.map((target) => target.identity),
      ],
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
      signal: input.signal,
    });
    if (shown.exitCode !== 0) return input.targets;
    const units = parseShownUnits(hostOutputText(shown, 'stdout'));
    const files = new Set<string>();
    for (const unit of units.values()) {
      if (unit.transient) {
        if (!unit.unparsedCommands) {
          for (const command of unit.commands) {
            if (systemdCommandProgram(command) !== command.path) files.add(command.path);
          }
        }
        continue;
      }
      if (unit.fragment === undefined) continue;
      files.add(unit.fragment);
      if (runtimeFragment(unit.fragment))
        for (const file of commandFiles(unit)) files.add(file);
    }
    const owners = input.owner
      ? await input.owner([...files], input.signal)
      : new Map<string, RuntimePlatformOwner>();
    return input.targets.map((target) => {
      const unit = units.get(target.identity);
      const platform = unit && platformOf(unit, owners, input.pm2Homes ?? []);
      return {
        ...target,
        ...(unit?.workingDirectory ? { workingDirectory: unit.workingDirectory } : {}),
        ...(unit?.program ? { program: unit.program } : {}),
        ...(unit?.transient
          ? {
              transient: {
                ...(unit.slice ? { slice: unit.slice } : {}),
                programs: transientPrograms(unit, owners),
              },
            }
          : {}),
        ...(platform ? { platform } : {}),
      };
    });
  } catch {
    return input.targets;
  }
}
