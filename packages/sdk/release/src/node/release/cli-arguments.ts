import { z } from 'zod';

const IntegerSchema = z.coerce.number().int().positive();
/**
 * A measured integer, which may be zero.
 *
 * Separate from `integer` because the two answer different questions. A limit, a
 * page count or a byte budget of zero asks for nothing and is a typo worth
 * refusing. A *measurement* of zero is an answer: a stage that finished inside a
 * millisecond took 0 ms, and the first transition of a run is ordinal 0. Folded
 * into one kind, the strict reading refused exactly those — a fast stage's
 * duration was rejected by the writer and the transition was lost, while the
 * release it belonged to carried on.
 */
const MeasuredIntegerSchema = z.coerce.number().int().nonnegative();

export type NodeOptionKind = 'string' | 'integer' | 'measured-integer' | 'flag';

const VALUE_WORDS: Readonly<Record<NodeOptionKind, string>> = {
  string: '<value>',
  integer: '<positive integer>',
  'measured-integer': '<integer, 0 or more>',
  flag: '',
};

/**
 * A command line a node command cannot take, or a request for its usage (`--help`, `-h`).
 * It is the operator's mistake, not the command's failure: the multicall answers it with the
 * command's usage and no stack.
 */
export class NodeCliUsageError extends Error {
  readonly code = 'node-cli-usage';
  constructor(
    message: string,
    /** The options the command takes, when the refusing code knows them; its usage is then printed. */
    readonly allowed: Readonly<Record<string, NodeOptionKind>> | null,
    readonly help = false,
    /** The subcommand the options belong to, named in the usage after the command. */
    readonly subcommand: string | null = null,
    /** The code a refused command line exits with; a command whose own codes include 2 names another. */
    readonly exitCode = 2,
  ) {
    super(message);
    this.name = 'NodeCliUsageError';
  }
}

/** How `command` is called, which options it takes and what its exit codes mean. */
export function describeNodeCliUsage(
  command: string,
  allowed: Readonly<Record<string, NodeOptionKind>>,
): string {
  const options = Object.entries(allowed).map(([name, kind]) =>
    `  ${name} ${VALUE_WORDS[kind]}`.trimEnd(),
  );
  const example = [
    command,
    ...Object.entries(allowed).map(([name, kind]) =>
      `${name} ${VALUE_WORDS[kind]}`.trimEnd(),
    ),
  ].join(' ');
  return [
    `usage: ${command}${options.length === 0 ? '' : ' [options]'}`,
    options.length === 0 ? 'options: none' : 'options:',
    ...options,
    `example: ${example}`,
    'exit: 0 answered, 1 the command failed, 2 the command line was refused',
  ].join('\n');
}

/**
 * One option's value read through its schema. A value the schema refuses, or a required option
 * left out, is the operator's command line: it is refused with the option's name, not a stack.
 * A schema that says why in its own words (`z.string({ error })`) is quoted as it says it.
 */
export function nodeOption<T>(
  schema: z.ZodType<T>,
  options: Readonly<Record<string, string | number | boolean>>,
  name: string,
  /** The value the command takes when the option is left out. */
  fallback?: string | number | boolean | null,
): T {
  const value = options[name] ?? fallback;
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new NodeCliUsageError(optionRefusal(name, value, parsed.error), null);
}

/** An option whose value is a JSON document, read through the document's schema. */
export function nodeJsonOption<T>(
  schema: z.ZodType<T>,
  options: Readonly<Record<string, string | number | boolean>>,
  name: string,
): T {
  const text = String(options[name]);
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch (cause) {
    throw new NodeCliUsageError(
      `${name} takes a JSON document: ${cause instanceof Error ? cause.message : String(cause)}`,
      null,
    );
  }
  const parsed = schema.safeParse(document);
  if (parsed.success) return parsed.data;
  throw new NodeCliUsageError(optionRefusal(name, document, parsed.error), null);
}

/** Why an option's value was refused: its absence, or the first thing its schema says about it. */
function optionRefusal(name: string, value: unknown, error: z.ZodError): string {
  const issue = error.issues[0];
  const said = issue?.message ?? 'is not valid';
  /* zod's own words for a missing value open with `Invalid input` or `Invalid option`; a schema's own words are kept. */
  if (value === undefined && (!issue || /^Invalid (input|option)/.test(said)))
    return `${name} is required`;
  return `${name}${issue && issue.path.length > 0 ? `.${issue.path.join('.')}` : ''}: ${said}`;
}

/**
 * The options a node command accepts, and nothing else.
 *
 * `flag` consumes no value, which is why the arguments are walked rather than
 * stepped through in pairs: a switch that has to be written `--dry-run true`
 * reads like a value somebody forgot to fill in, and the first person to type
 * `--dry-run` alone would get `Every option requires one value` about an option
 * that requires none.
 */
export function parseFixedNodeReleaseArguments(
  args: string[],
  allowed: Readonly<Record<string, NodeOptionKind>>,
  subcommand: string | null = null,
): Record<string, string | number | boolean> {
  const refuse = (message: string) =>
    new NodeCliUsageError(message, allowed, false, subcommand);
  const result: Record<string, string | number | boolean> = {};
  let index = 0;
  while (index < args.length) {
    const option = args[index];
    const kind = option === undefined ? undefined : allowed[option];
    if ((option === '--help' || option === '-h') && kind === undefined)
      throw new NodeCliUsageError(option, allowed, true, subcommand);
    if (option === undefined || kind === undefined) {
      throw refuse(`Unsupported option: ${option ?? '<missing>'}`);
    }
    if (result[option] !== undefined) throw refuse(`Duplicate option: ${option}`);
    if (kind === 'flag') {
      result[option] = true;
      index += 1;
      continue;
    }
    const value = args[index + 1];
    if (value === undefined) throw refuse('Every option requires one value');
    if (kind === 'string') result[option] = value;
    else {
      const parsed = (
        kind === 'integer' ? IntegerSchema : MeasuredIntegerSchema
      ).safeParse(value);
      if (!parsed.success)
        throw refuse(
          `${option} takes ${VALUE_WORDS[kind]}, not ${JSON.stringify(value)}`,
        );
      result[option] = parsed.data;
    }
    index += 2;
  }
  return result;
}
