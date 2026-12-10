import {
  CliArgumentError,
  type CliCommandDefinition,
  type CliConfig,
  coerceJsonArgs,
  createCli,
  createCliInvoker,
  parseCliArgs,
  renderCliView,
  scanCliInvocation,
} from 'stitchkit/cli';
import { suggestNextCommand } from '../cli/errors.ts';
import { sanitizeTerminalText } from './terminal-presentation.ts';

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
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(scan.commandTokens, definition.input, {
      positionals: settings?.positionals,
      aliases: new Map(Object.entries(settings?.aliases ?? {})),
      separatedBefore: scan.separatedBefore,
    });
  } catch (error) {
    if (!(error instanceof CliArgumentError)) throw error;
    return refuse(error.message, 2, definition.name);
  }
  const options = scan.framework;
  const { toolArgs } = parsed;
  if (options.json || definition.output === undefined) {
    await createCli({ ...config, stdout, stderr, exit });
    return;
  }
  if (
    options.wait ||
    options.waitTimeout !== undefined ||
    options.outputDir !== undefined
  )
    return refuse('wait and output-dir are not configured for native commands.');
  if (options.dryRun) {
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
    handler: (context) => definition.handler({ ...context, options, stdout, stderr }),
  };
  const invoker = await createCliInvoker({
    name: config.name,
    commands: [command],
  });
  const result = await invoker.invoke(definition.name, toolArgs);
  if (!result.ok) {
    const error = result.error;
    /* Input the command's schema refuses is the command line, as every node command answers it. */
    return refuse(
      `${error?.code ?? 'failed'}: ${error?.message ?? 'Command failed'}${error?.hint ? `. ${error.hint}` : ''}`,
      error?.code === 'VALIDATION_ERROR' ? 2 : result.exitCode,
      definition.name,
    );
  }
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
