import {
  createDefaultDevStandHostDriver,
  type DevStandHostDriver,
} from '../dev-stand/host-driver.ts';
import { runQuickRunCli } from './cli.ts';
import { QuickRunNameSchema } from './contract.ts';
import { loadOwnedQuickRunUnit } from './observe.ts';

const QUICK_RUN_DIRECT_COMMANDS: ReadonlySet<string> = new Set([
  'run',
  'start',
  'list',
  'ls',
  'stop',
  'delete',
  'export',
]);

const QUICK_RUN_FALLBACK_COMMANDS: ReadonlySet<string> = new Set([
  'status',
  'logs',
  'restart',
  'remove',
]);

/** Extra usage and command lines appended to `devkit-dev --help` for declaration-free quick-run. */
export const QUICK_RUN_DEV_HELP_USAGE =
  '       devkit-dev <run|start|list|stop|delete|export|quick> [options]';

export const QUICK_RUN_DEV_HELP_COMMANDS: readonly string[] = [
  '  run [opts] <cmd>     Launch a single process over systemd without a declaration file',
  '  list                 List declaration-free quick-run processes on this node',
  '  stop <name>          Stop a declaration-free quick-run process',
  '  delete <name>        Stop, disable, and delete a quick-run process unit',
  '  export <name>        Generate a valid devkit.dev.ts from a quick-run process',
  '  quick <cmd> ...      Explicitly address quick-run commands (run|list|status|logs|restart|stop|delete|export)',
];

/** Route unambiguous quick-run subcommands directly from `devkit-dev` before declaration lookup. */
export async function tryDirectQuickRunDispatch(input: {
  cwd: string;
  args: readonly string[];
  driver?: DevStandHostDriver;
  write: (line: string) => void;
}): Promise<number | null> {
  const firstToken = input.args[0];
  if (firstToken === 'quick') {
    return await runQuickRunCli({
      cwd: input.cwd,
      args: input.args.slice(1),
      ...(input.driver !== undefined ? { driver: input.driver } : {}),
      write: input.write,
      program: 'devkit-dev quick',
    });
  }
  if (firstToken !== undefined && QUICK_RUN_DIRECT_COMMANDS.has(firstToken)) {
    return await runQuickRunCli({
      cwd: input.cwd,
      args: input.args,
      ...(input.driver !== undefined ? { driver: input.driver } : {}),
      write: input.write,
      program: 'devkit-dev',
    });
  }
  return null;
}

/**
 * When `devkit-dev <status|logs|restart|remove> <name>` finds no `devkit.dev.ts` and `--config`
 * was not given, check if `<name>` names an owned quick-run unit and route it there.
 */
export async function tryQuickRunFallbackDispatch(input: {
  cwd: string;
  args: readonly string[];
  command: string | null;
  configPath?: string;
  roles: readonly string[];
  driver?: DevStandHostDriver;
  write: (line: string) => void;
}): Promise<number | null> {
  if (
    input.command === null ||
    input.configPath !== undefined ||
    !QUICK_RUN_FALLBACK_COMMANDS.has(input.command) ||
    input.roles.length !== 1
  ) {
    return null;
  }
  const candidateName = input.roles[0];
  if (
    candidateName === undefined ||
    !QuickRunNameSchema.safeParse(candidateName).success
  ) {
    return null;
  }
  const driver = input.driver ?? createDefaultDevStandHostDriver();
  try {
    await loadOwnedQuickRunUnit({
      name: candidateName,
      systemdUnitDir: driver.systemdUnitDir,
    });
  } catch {
    // tolerates: no owned quick-run matches this name; let the original dev-stand-declaration-missing refusal propagate.
    return null;
  }
  return await runQuickRunCli({
    cwd: input.cwd,
    args: input.args,
    driver,
    write: input.write,
    program: 'devkit-dev',
  });
}
