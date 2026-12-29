import {
  CliArgumentError,
  type CliCommandDefinition,
  type CliConfig,
  type CliStep,
  coerceJsonArgs,
  createCli,
  createCliInvoker,
  parseCliArgs,
  renderCliView,
  scanCliInvocation,
  startCliStep,
} from 'stitchkit/cli';
import { isStitchErrorCode, STITCH_ERROR_STATUS } from 'stitchkit/contract';
import { currentProcessEnvironment } from '../../../src/command.ts';
import { suggestNextCommand } from '../cli/errors.ts';
import { bindStepInterruptHandlers } from '../cli/step-interrupt.ts';
import { sanitizeTerminalText } from './terminal-presentation.ts';

function isTerminalRefusalCode(code: string): boolean {
  if (isStitchErrorCode(code)) {
    const status = STITCH_ERROR_STATUS[code];
    return status < 500 && status !== 408 && status !== 499;
  }
  return code === 'REFUSED';
}

/** A command that runs until somebody stops it, as asked here: it is no step, whichever way it answers. */
function isLongRunningTerminalCommand(
  programName: string,
  commandName: string,
  toolArgs: Readonly<Record<string, unknown>>,
  argv: readonly string[],
): boolean {
  if (commandName === 'logs' && toolArgs.follow) return true;
  if (
    programName === 'apps' &&
    commandName === 'list' &&
    argv[0] !== 'list' &&
    process.stdout.isTTY
  ) {
    return true;
  }
  return false;
}

function humanValue(value: unknown): string {
  if (value === undefined) return '—';
  if (value === null) return '—';
  if (typeof value !== 'object') return sanitizeTerminalText(String(value));
  if (Array.isArray(value)) return value.map(humanValue).join(', ');
  return Object.entries(value)
    .map(([key, item]) => `${sanitizeTerminalText(key)}: ${humanValue(item)}`)
    .join('\n');
}

/**
 * One public StitchKit grammar and invoker, with a human terminal result policy.
 * No emitted JSON is reparsed; errors are the invoker's structured result.
 * Machine, help and version retain the framework's owning transport.
 */
export async function runTerminalCli(config: CliConfig): Promise<void> {
  const argv = config.argv ?? Bun.argv.slice(2);
  const stdout =
    config.stdout ??
    ((text: string) => {
      process.stdout.write(text);
    });
  const stderr =
    config.stderr ??
    ((text: string) => {
      process.stderr.write(text);
    });
  const exit =
    config.exit ??
    ((code: number) => {
      process.exitCode = code;
    });
  const refuse = (message: string, code = 2, commandName = '') => {
    const clean = sanitizeTerminalText(message);
    const next =
      config.name === 'devkit'
        ? `\nNext: ${suggestNextCommand(commandName || 'devkit', new Error(clean))}`
        : '';
    stderr(`${config.name}: ${clean}${next}\n`);
    exit(code);
  };
  const scan = scanCliInvocation(argv, {
    ...(config.globalOptions ? { appGlobals: config.globalOptions } : {}),
    ...(config.defaultCommand !== undefined
      ? { defaultCommand: config.defaultCommand }
      : {}),
  });
  if (scan.error) return refuse(scan.error.message);
  if (
    scan.topLevelHelp ||
    scan.version ||
    scan.command === 'help' ||
    scan.framework.help ||
    scan.framework.schema
  ) {
    /* Here the library only prints help or refuses the command line; its refusal is code 2. */
    await createCli({
      ...config,
      stdout,
      stderr,
      exit: (code) => exit(code === 1 ? 2 : code),
    });
    return;
  }
  const definition = config.commands?.find((command) => command.name === scan.command);
  if (!definition)
    return refuse(`Unknown command "${scan.command ?? ''}". See ${config.name} --help.`);
  const settings = config.commandSettings?.[definition.name];
  const positionals = settings?.positionals;
  /* `parseCliArgs` reads a list alone, and StitchKit gives out no function that makes one of the word. */
  if (positionals === 'required-first')
    throw new Error(
      `commandSettings.${definition.name}.positionals names the fields one by one here, not 'required-first'.`,
    );
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(scan.commandTokens, definition.input, {
      positionals,
      aliases: new Map(Object.entries(settings?.aliases ?? {})),
      separatedBefore: scan.separatedBefore,
    });
  } catch (error) {
    if (!(error instanceof CliArgumentError)) throw error;
    return refuse(error.message, 2, definition.name);
  }
  const options = scan.framework;
  const { toolArgs } = parsed;
  const serves = isLongRunningTerminalCommand(
    config.name,
    definition.name,
    toolArgs,
    argv,
  );
  if (options.json || definition.output === undefined) {
    const commands = config.commands?.map((command) =>
      command === definition ? { ...command, serves } : command,
    );
    await createCli({
      ...config,
      ...(commands === undefined ? {} : { commands }),
      stdout,
      stderr,
      exit,
    });
    return;
  }
  if (
    options.wait ||
    options.waitTimeout !== undefined ||
    options.outputDir !== undefined
  )
    return refuse('wait and output-dir are not configured for native commands.');
  /* A command with a plan of its own answers with it; the others show the arguments that were read. */
  const plan = options.dryRun ? definition.dryRun : undefined;
  if (options.dryRun && plan === undefined) {
    const validated = definition.input.safeParse(
      coerceJsonArgs(toolArgs, definition.input),
    );
    if (!validated.success)
      return refuse(
        validated.error.issues
          .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
          .join('; '),
      );
    stdout(
      `Preview · ${config.name} ${definition.name}\n${humanValue(validated.data)}\nNo action performed.\n`,
    );
    return exit(0);
  }
  const command: CliCommandDefinition = {
    ...definition,
    handler: (context) =>
      (plan ?? definition.handler)({ ...context, options, stdout, stderr }),
  };
  const invoker = await createCliInvoker({
    name: config.name,
    commands: [command],
  });
  let step: CliStep | null = null;
  let unbindSignals: (() => void) | null = null;
  if (currentProcessEnvironment().STITCHKIT_STEPS && !serves && plan === undefined) {
    step = startCliStep({
      program: { name: config.name, title: config.title ?? config.name },
      operation: definition.name,
      input: toolArgs,
      ...(definition.shown !== undefined ? { shown: definition.shown } : {}),
      ...(definition.effect !== undefined ? { effect: definition.effect } : {}),
      schemas: {
        input: definition.input,
        output: definition.output,
      },
    });
    unbindSignals = bindStepInterruptHandlers(step);
  }
  let result: Awaited<ReturnType<typeof invoker.invoke>>;
  try {
    result = await invoker.invoke(definition.name, toolArgs);
  } catch (error) {
    step?.fail({ code: 'UNEXPECTED_ERROR' });
    unbindSignals?.();
    throw error;
  }
  unbindSignals?.();
  if (!result.ok) {
    const error = result.error;
    const code = error?.code ?? 'COMMAND_FAILED';
    const failure = { code, reason: error?.message };
    if (isTerminalRefusalCode(code)) step?.refuse(failure);
    else step?.fail(failure);
    /* Input the command's schema refuses is the command line, as every node command answers it. */
    return refuse(
      `${error?.code ?? 'failed'}: ${error?.message ?? 'Command failed'}${error?.hint ? `. ${error.hint}` : ''}`,
      error?.code === 'VALIDATION_ERROR' ? 2 : result.exitCode,
      definition.name,
    );
  }
  if (result.exitCode === 0) step?.succeed(result.data);
  else step?.fail({ output: result.data });
  if (options.view) {
    try {
      const view = renderCliView(result.data, options.view);
      const text = view.kind === 'text' ? view.text : humanValue(view.data);
      stdout(`${text.split('\n').map(sanitizeTerminalText).join('\n')}\n`);
    } catch (error) {
      if (!(error instanceof CliArgumentError)) throw error;
      return refuse(error.message);
    }
  } else {
    stdout(
      definition.present?.({ result: result.data, options }) ??
        `${humanValue(result.data)}\n`,
    );
  }
  exit(result.exitCode);
}
