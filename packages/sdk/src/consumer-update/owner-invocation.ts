import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { parseCliArgs, scanCliInvocation } from 'stitchkit/cli';
import { ConsumerUpdateRunRequestSchema } from './owner-contract.ts';

/**
 * The default command of the `devkit` CLI that owns `consumer-update`
 * (`release/src/devkit-cli.ts`): the proof routes a line the way that CLI routes it.
 */
const DEVKIT_DEFAULT_COMMAND = 'status';

/** Parse actual native argv with the same scanner, routing and request contract as the public CLI. */
export async function assertSupportedControllerInvocation(
  record: { argv: string[]; cwd: string },
  root: string,
  issuerNode: string,
): Promise<void> {
  const [executable, ...argv] = record.argv;
  const scan = scanCliInvocation(argv, { defaultCommand: DEVKIT_DEFAULT_COMMAND });
  if (
    !executable ||
    scan.error ||
    scan.version ||
    scan.topLevelHelp ||
    scan.command !== 'consumer-update'
  )
    throw new Error(
      'Consumer update controller invocation is not the installed owning command',
    );
  // Native authority requires one unambiguous selection per option, including
  // boolean negations. This is a proof constraint; coercion stays with StitchKit.
  const seen = new Set<string>();
  for (const token of scan.commandTokens) {
    if (token === '--') break;
    const option = /^--(?:no-)?([^=]+)(?:=.*)?$/.exec(token)?.[1];
    if (!option) continue;
    if (seen.has(option))
      throw new Error('Consumer update controller repeated option refused');
    seen.add(option);
  }
  const parsed = parseCliArgs(scan.commandTokens, ConsumerUpdateRunRequestSchema, {
    positionals: ['root'],
    separatedBefore: scan.separatedBefore,
  });
  const request = ConsumerUpdateRunRequestSchema.parse(parsed.toolArgs);
  const framework = scan.framework;
  if (
    request.check === true ||
    framework.dryRun ||
    framework.help ||
    framework.wait ||
    framework.waitTimeout !== undefined ||
    framework.outputDir !== undefined ||
    framework.view !== undefined ||
    (request.issuer !== undefined && request.issuer !== issuerNode) ||
    (await realpath(path.resolve(record.cwd, request.root))) !== root
  )
    throw new Error('Consumer update controller complete invocation refused');
}
