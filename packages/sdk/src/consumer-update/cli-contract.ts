import path from 'node:path';
import { CliArgumentError, parseCliArgs } from 'stitchkit/cli';
import { z } from 'zod';

const Text = z.string().min(1);
/** Input belongs to the updater; presentation flags belong to StitchKit's CLI parser. */
export const ConsumerUpdaterCliInputSchema = z.strictObject({
  root: Text.optional(),
  tag: Text.optional(),
  staging: Text.optional(),
  origin: Text.optional(),
  'trust-key': Text.optional(),
  digest: Text.optional(),
  'allow-downgrade': z.boolean().optional(),
  install: Text.optional(),
  align: z.boolean().optional(),
  'owner-launch': Text.optional(),
});

/** Actionable refusal when `--install` is passed without a multi-boundary declaration file. */
export const BARE_INSTALL_OPTION_MESSAGE =
  '--install expects a multi-boundary declaration file (--install <declaration.json>); ordinary updates and single-root first adoptions already run bun install without --install — run `devkit consumer-update <root>`';

const VALUE_TAKING_UPDATER_OPTIONS: ReadonlySet<string> = new Set([
  '--root',
  '--tag',
  '--staging',
  '--origin',
  '--trust-key',
  '--digest',
  '--owner-launch',
  '--issuer',
  '--version',
  '--output-dir',
  '--view',
  '--wait-timeout',
]);

/** Whether CLI command tokens pass `--install` without a declaration file value before `--`. */
export function hasBareInstallOption(tokens: readonly string[]): boolean {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '--') return false;
    if (token !== '--install' && token !== '--install=') continue;
    if (index > 0 && VALUE_TAKING_UPDATER_OPTIONS.has(tokens[index - 1] ?? '')) {
      continue;
    }
    if (token === '--install=') return true;
    const next = tokens[index + 1];
    if (next === undefined || next === '--' || next.startsWith('-')) return true;
  }
  return false;
}

/**
 * What the updater prints when its arguments cannot be accepted, ahead of the reason. Every
 * public option of the schema above is named here; `--owner-launch` is the owner worker's own
 * token and is not for a person to type.
 */
export const CONSUMER_UPDATER_USAGE =
  'Usage: devkit-update [consumer-root] [--install <declaration.json>] [--tag vX.Y.Z] [--staging <dir>] [--origin <dir> --trust-key <pem> [--digest <sha256>]] [--allow-downgrade] [--align] [--dry-run] [--json]\n' +
  "Ordinary updates and single-root first adoptions already run bun install without --install; pass --install <declaration.json> only for multi-boundary first adoptions. Without --origin, this machine's signed origin profile is used; a machine with neither is refused. A resolved suite older than the installed one is refused unless --allow-downgrade accompanies an exact --tag.";

/** Arguments the updater cannot accept are refused with its usage and, beneath it, the reason. */
export function parseConsumerUpdaterCli(argv: string[]) {
  try {
    return readConsumerUpdaterCli(argv);
  } catch (cause) {
    throw new Error(CONSUMER_UPDATER_USAGE, { cause });
  }
}

function readConsumerUpdaterCli(argv: string[]) {
  let parsed: ReturnType<typeof parseCliArgs>;
  try {
    parsed = parseCliArgs(argv, ConsumerUpdaterCliInputSchema, {
      positionals: ['root'],
    });
  } catch (error) {
    if (error instanceof CliArgumentError && hasBareInstallOption(argv)) {
      throw new Error(BARE_INSTALL_OPTION_MESSAGE, { cause: error });
    }
    throw error;
  }
  if (!parsed.options.help && hasBareInstallOption(argv)) {
    throw new Error(BARE_INSTALL_OPTION_MESSAGE);
  }
  const input = ConsumerUpdaterCliInputSchema.parse(parsed.toolArgs);
  const { options } = parsed;
  if (
    options.help ||
    options.quiet ||
    options.wait ||
    options.waitTimeout !== undefined ||
    options.outputDir !== undefined ||
    options.view !== undefined
  )
    throw new Error('Updater supports only --json and --dry-run presentation options');
  const ownerLaunch = input['owner-launch'];
  if (
    ownerLaunch &&
    (!options.json ||
      options.dryRun ||
      Object.keys(input).some((key) => key !== 'root' && key !== 'owner-launch'))
  )
    throw new Error(
      'Consumer update owner worker accepts only its native launch token and --json',
    );
  if (input.origin ? !input['trust-key'] : input['trust-key'] || input.digest)
    throw new Error(
      'Updater --origin requires --trust-key; --trust-key and --digest require --origin',
    );
  return {
    consumerRoot: input.root ?? '.',
    tag: input.tag,
    staging: input.staging,
    originRoot: input.origin,
    trustKeyPath: input['trust-key'],
    expectedSuiteDigest: input.digest,
    allowDowngrade: input['allow-downgrade'] ?? false,
    dryRun: options.dryRun,
    json: options.json,
    installFile: input.install ? path.resolve(input.install) : undefined,
    align: input.align ?? false,
    ownerLaunch,
  };
}
