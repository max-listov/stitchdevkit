/*
 * A compiler that a fixture's own command line starts (a consumer gate the release runs, not
 * the test) holding one of the run's compiler places, like the compilers the tests start
 * themselves. The places are named on the command line, because a gate runs in the environment
 * the release gives it, not in the test's.
 */
import path from 'node:path';
import {
  COMPILER_SLOTS_ENVIRONMENT,
  withCompilerSlot,
} from '../../packages/sdk/src/compiler-admission.ts';
import { runTerminalCommand } from '../../packages/sdk/src/terminal-command.ts';

/**
 * The words that put a command into one of the run's compiler places, for a command line a
 * fixture writes; none when the run names no places, so the command starts at once.
 */
export function compilerSlotPrefix(
  environment: Readonly<Record<string, string | undefined>> = Bun.env,
): string[] {
  const places = environment[COMPILER_SLOTS_ENVIRONMENT];
  if (places === undefined || places === '') return [];
  return ['bun', path.join(import.meta.dir, 'compiler-slot-command.ts'), places];
}

if (import.meta.main) {
  const [places, executable, ...args] = Bun.argv.slice(2);
  if (!places || !executable)
    throw new Error('compiler-slot-command needs <places directory> <command> [args…]');
  process.exitCode = await withCompilerSlot(
    () => runTerminalCommand({ argv: [executable, ...args], environment: 'ambient' }),
    { [COMPILER_SLOTS_ENVIRONMENT]: places },
  );
}
