import path from 'node:path';
import { programNameOf } from '../../../src/process-names.ts';
import { encodeArgv } from './systemd-unit-values.ts';

/*
 * Linux names a process after the file it was started from, so every service run by Bun is `bun` in
 * `ps` and `top` and nobody can tell whose it is. A unit therefore starts its runtime through a link
 * that carries the name of the service:
 *
 *     ExecStart=@"<place>/process-names/example-api" "<runtime>/bun" "<entrypoint>" …
 *
 * `@` makes the second word the first argument, so the command line is what it would be without the
 * link; `/proc/<pid>/exe` and `process.execPath` are the runtime, because the kernel follows the link.
 * The first argument also keeps Bun being Bun: it takes the behaviour of Node from a name that ends
 * with `node`, and a service may be called that.
 */
const PROCESS_NAMES_DIRECTORY = 'process-names';

/** The link of one service and the runtime it leads to. */
export interface NamedLauncher {
  readonly link: string;
  readonly target: string;
}

/** The place of the link of `unit` below `place`. The kernel shows the first 15 characters of the name. */
export function processNameLink(place: string, unit: string): string {
  return path.join(place, PROCESS_NAMES_DIRECTORY, unit.replace(/\.service$/, ''));
}

/**
 * The link that names a service, or `null` for a program that is not a runtime shared by many
 * services: it has a name of its own already, and a script would see the link as its path. `name` is
 * the unit, or a shorter name the service gives itself.
 */
export function namedLauncher(
  place: string,
  name: string,
  executable: string,
): NamedLauncher | null {
  if (!/^(?:bun|node)$/.test(programNameOf(executable))) return null;
  return { link: processNameLink(place, name), target: executable };
}

/** The value of `ExecStart=`. `argv[0]` stays the runtime whether the start is named or not. */
export function renderExecStart(
  argv: readonly string[],
  named: NamedLauncher | null,
): string {
  const command = argv.map(encodeArgv).join(' ');
  return named ? `@${encodeArgv(named.link)} ${command}` : command;
}

/** Whether a unit's program is the link of a service, which says nothing about the program itself. */
export function isProcessNameLink(program: string): boolean {
  return path.basename(path.dirname(program)) === PROCESS_NAMES_DIRECTORY;
}
