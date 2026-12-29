import { parseArguments } from './cli-arguments.ts';
import { type CliCommand, type CliContext, CliExit } from './cli-context.ts';
import { usageOf } from './cli-usage.ts';

/** What the process gives an operation: everything of its context but the parsed command line. */
export type CliEnvironment = Omit<CliContext, 'options' | 'paths'>;

const JSON_OPERATIONS = new Set([
  'gate-status',
  'client-source-names',
  'owner-leaks',
  'prose-scripts',
  'doc-blocks',
  'doc-views',
]);

/** One operation on its own arguments, as the exit code it ends with; nothing here exits the process. */
export async function invokeOperation(
  operation: string,
  command: CliCommand,
  argv: readonly string[],
  environment: CliEnvironment,
): Promise<number> {
  const usage =
    argv.includes('--help') || argv.includes('-h') ? usageOf(operation) : null;
  if (usage !== null) {
    environment.out(usage);
    return 0;
  }
  const parsed = parseArguments(argv);
  if (parsed.status === 'refused') {
    environment.err(parsed.message);
    return 2;
  }
  if (parsed.options.has('--json') && !JSON_OPERATIONS.has(operation)) {
    environment.err(`${operation} does not accept --json`);
    return 2;
  }
  /* `scan` acts on paths and refuses none; every other operation states its own arguments. */
  if (operation === 'scan' && parsed.paths.length === 0) {
    environment.err(`Usage: devkit quality ${operation} <file-or-directory> [...]`);
    return 2;
  }
  try {
    return await command({
      ...environment,
      options: parsed.options,
      paths: parsed.paths,
    });
  } catch (error) {
    if (error instanceof CliExit) return error.code;
    throw error;
  }
}
