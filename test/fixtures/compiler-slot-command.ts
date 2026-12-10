/*
 * A compiler that a fixture's own command line starts (a consumer gate the release runs, not
 * the test) holding one of the run's compiler places, like the compilers the tests start
 * themselves. The places, their count and their telemetry logs travel on the command line,
 * because a gate runs in the environment the release gives it, not in the test's.
 */
import path from 'node:path';
import {
  COMPILER_SLOT_COUNT_ENVIRONMENT,
  COMPILER_SLOT_LOG_ENVIRONMENT,
  COMPILER_SLOTS_ENVIRONMENT,
  COMPILER_WEIGHT_LOG_ENVIRONMENT,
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
  const count = environment[COMPILER_SLOT_COUNT_ENVIRONMENT];
  const slotLog = environment[COMPILER_SLOT_LOG_ENVIRONMENT];
  const weightLog = environment[COMPILER_WEIGHT_LOG_ENVIRONMENT];
  return [
    'bun',
    path.join(import.meta.dir, 'compiler-slot-command.ts'),
    places,
    ...(count ? ['--count', count] : []),
    ...(slotLog ? ['--slot-log', slotLog] : []),
    ...(weightLog ? ['--weight-log', weightLog] : []),
    '--',
  ];
}

/** Parse `<places> [--count N] [--slot-log P] [--weight-log P] [--] <command> [args…]`. */
export function parseCompilerSlotCommand(
  argv: readonly string[],
  baseEnvironment: Readonly<Record<string, string | undefined>> = Bun.env,
): {
  command: [string, ...string[]];
  environment: Record<string, string | undefined>;
} {
  const [places, ...rest] = argv;
  if (!places)
    throw new Error('compiler-slot-command needs <places directory> <command> [args…]');
  let count: string | undefined;
  let slotLog: string | undefined;
  let weightLog: string | undefined;
  let index = 0;
  while (index < rest.length) {
    const token = rest[index];
    if (token === '--') {
      index += 1;
      break;
    }
    if (token === '--count' || token === '--slot-log' || token === '--weight-log') {
      const value = rest[index + 1];
      if (!value)
        throw new Error(`compiler-slot-command option ${token} requires a value`);
      if (token === '--count') count = value;
      else if (token === '--slot-log') slotLog = value;
      else weightLog = value;
      index += 2;
      continue;
    }
    break;
  }
  const [executable, ...args] = rest.slice(index);
  if (!executable)
    throw new Error('compiler-slot-command needs <places directory> <command> [args…]');
  return {
    command: [executable, ...args],
    environment: {
      [COMPILER_SLOTS_ENVIRONMENT]: places,
      [COMPILER_SLOT_COUNT_ENVIRONMENT]:
        count ?? baseEnvironment[COMPILER_SLOT_COUNT_ENVIRONMENT],
      [COMPILER_SLOT_LOG_ENVIRONMENT]:
        slotLog ?? baseEnvironment[COMPILER_SLOT_LOG_ENVIRONMENT],
      [COMPILER_WEIGHT_LOG_ENVIRONMENT]:
        weightLog ?? baseEnvironment[COMPILER_WEIGHT_LOG_ENVIRONMENT],
    },
  };
}

if (import.meta.main) {
  const { command, environment } = parseCompilerSlotCommand(Bun.argv.slice(2));
  process.exitCode = await withCompilerSlot(
    () => runTerminalCommand({ argv: command, environment: 'ambient' }),
    environment,
  );
}
