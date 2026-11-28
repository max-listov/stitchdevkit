import { INSTALLED_COMMANDS } from './commands.ts';

/*
 * The commands the node's one executable answers to, apart from the executable.
 *
 * The executable loads each command's module on demand, and a library that only
 * needs the list — the installer linking a name per command, a test pinning the
 * set — must not reach the module that does the loading: Bun's bundler emits an
 * undefined helper when a bundle both imports those modules and loads them on
 * demand, and a release runner built from the library failed on it.
 */
export type NodeMulticallCommand = (typeof INSTALLED_COMMANDS)[number]['command'];

/** The names are the installed commands'; a command is added in `commands.ts` and nowhere else. */
export const NODE_MULTICALL_COMMANDS: readonly NodeMulticallCommand[] =
  INSTALLED_COMMANDS.map((entry) => entry.command);

export function isNodeMulticallCommand(command: string): command is NodeMulticallCommand {
  return NODE_MULTICALL_COMMANDS.some((known) => known === command);
}

export const INTERNAL_NODE_MULTICALL_COMMAND = 'project-runner';
export const NODE_WORKLOAD_GUARD_COMMAND = 'node-workload-guard';
