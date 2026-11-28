import path from 'node:path';
import { parseCliArgs } from 'stitchkit/cli';
import { z } from 'zod';

const Text = z.string().min(1);
/** Input belongs to the updater; presentation flags belong to StitchKit's CLI parser. */
export const ConsumerUpdaterCliInputSchema = z.strictObject({
  root: Text.optional(),
  tag: Text.optional(),
  staging: Text.optional(),
  repo: Text.optional(),
  origin: Text.optional(),
  'trust-key': Text.optional(),
  digest: Text.optional(),
  'github-fallback': z.boolean().optional(),
  'allow-downgrade': z.boolean().optional(),
  install: Text.optional(),
  align: z.boolean().optional(),
  'owner-launch': Text.optional(),
});

/**
 * What the updater prints when its arguments cannot be accepted, ahead of the reason. Every
 * public option of the schema above is named here; `--owner-launch` is the owner worker's own
 * token and is not for a person to type.
 */
export const CONSUMER_UPDATER_USAGE =
  'Usage: devkit-update [consumer-root] [--install <declaration.json>] [--tag vX.Y.Z] [--staging <dir>] [--origin <dir> --trust-key <pem> [--digest <sha256>] [--github-fallback]] [--repo <owner/name>] [--allow-downgrade] [--align] [--dry-run] [--json]\n' +
  "Without --tag, this machine's signed origin profile is used; without one, the public mirror answers and says so. A resolved suite older than the installed one is refused unless --allow-downgrade accompanies an exact --tag.";

/** Arguments the updater cannot accept are refused with its usage and, beneath it, the reason. */
export function parseConsumerUpdaterCli(argv: string[]) {
  try {
    return readConsumerUpdaterCli(argv);
  } catch (cause) {
    throw new Error(CONSUMER_UPDATER_USAGE, { cause });
  }
}

function readConsumerUpdaterCli(argv: string[]) {
  const parsed = parseCliArgs(argv, ConsumerUpdaterCliInputSchema, {
    positionals: ['root'],
  });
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
  if (
    input.origin
      ? !input['trust-key']
      : input['trust-key'] || input.digest || input['github-fallback']
  )
    throw new Error(
      'Updater --origin requires --trust-key; --trust-key, --digest and --github-fallback require --origin',
    );
  return {
    consumerRoot: input.root ?? '.',
    tag: input.tag,
    staging: input.staging,
    repository: input.repo,
    originRoot: input.origin,
    trustKeyPath: input['trust-key'],
    expectedSuiteDigest: input.digest,
    githubFallback: input['github-fallback'] ?? false,
    allowDowngrade: input['allow-downgrade'] ?? false,
    dryRun: options.dryRun,
    json: options.json,
    installFile: input.install ? path.resolve(input.install) : undefined,
    align: input.align ?? false,
    ownerLaunch,
  };
}
