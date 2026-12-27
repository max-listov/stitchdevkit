import { defineCliCommand, scanCliInvocation } from 'stitchkit/cli';
import { z } from 'zod';
import { CONSUMER_GATE_DECLARATION_PATH } from '../../../src/accountability/schemas.ts';
import {
  BARE_INSTALL_OPTION_MESSAGE,
  hasBareInstallOption,
} from '../../../src/consumer-update/cli-contract.ts';
import { formatMechanicalMigrations } from '../../../src/consumer-update/mechanical-migrations.ts';
import { ConsumerUpdateRunRequestSchema } from '../../../src/consumer-update/owner-contract.ts';
import { ACTION_REQUIRED_EXIT } from '../../../src/consumer-update/worker-outcome.ts';
import { restoreDevkitArchive } from '../../../src/devkit-restore.ts';
import { publishHostedArchive } from '../../../src/hosted-archive.ts';
import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';
import {
  ConsumerUpdateIssuerConfigureInputSchema,
  ConsumerUpdateIssuerConfigureResultSchema,
  configureConsumerUpdateIssuer,
  consumerUpdateIssuerProfileFromOptions,
} from './authority-configure.ts';
import { describeConsumerChanges } from './breaking-changes.ts';
import { DependencyStorePruneSchema, pruneDependencyStore } from './dependency-store.ts';
import {
  GateDeclarationRequestSchema,
  GateDeclarationResultSchema,
  writeGateDeclaration,
} from './gate-declaration.ts';
import { runConsumerUpdate } from './run.ts';
import {
  type ConsumerUpdateRunResult,
  ConsumerUpdateRunResultSchema,
} from './run-contract.ts';

/** What an operator reads of an update: its status, its detail and what changes on the way. */
export function presentConsumerUpdate(result: ConsumerUpdateRunResult): string {
  const migrations =
    result.appliedMigrations && result.appliedMigrations.length > 0
      ? `${formatMechanicalMigrations(result.appliedMigrations).map(sanitizeTerminalText).join('\n')}\n`
      : '';
  const changes = result.changes
    ? `${describeConsumerChanges(result.changes).split('\n').map(sanitizeTerminalText).join('\n')}\n`
    : '';
  return `${result.status} · ${result.suite?.version ?? result.npmRelease?.version ?? 'version undetermined'}\n${sanitizeTerminalText(result.detail)}\n${migrations}${changes}`;
}

function rawSubcommandTokens(
  args: readonly string[],
  subcommand: string,
): readonly string[] | null {
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index];
    if (token === '--') return null;
    if (token === '--output-dir' || token === '--view' || token === '--wait-timeout') {
      index += 1;
      continue;
    }
    if (token?.startsWith('-')) continue;
    return token === subcommand ? args.slice(index + 1) : null;
  }
  return null;
}

/** Actionable refusal when `devkit consumer-update` receives bare `--install` without `<declaration.json>`. */
export function bareConsumerUpdateInstallRefusal(args: readonly string[]): string | null {
  const scan = scanCliInvocation([...args], { defaultCommand: 'status' });
  if (
    scan.error ||
    scan.topLevelHelp ||
    scan.version ||
    scan.framework.help ||
    scan.framework.schema ||
    scan.command !== 'consumer-update'
  ) {
    return null;
  }
  const rawTokens = rawSubcommandTokens(args, 'consumer-update') ?? scan.commandTokens;
  return hasBareInstallOption(rawTokens) ? BARE_INSTALL_OPTION_MESSAGE : null;
}

export function consumerUpdateCliCommands(input: {
  signal: AbortSignal;
  stderr: (text: string) => void;
  update?: typeof runConsumerUpdate;
  configure?: typeof configureConsumerUpdateIssuer;
  location?: { platform?: NodeJS.Platform; targetRoot?: string; homeDirectory?: string };
}) {
  return [
    defineCliCommand({
      name: 'consumer-update',
      description: `Update a consumer through either public npm (on machines configured with \`devkit source --github-releases <owner/repo>\` without \`origin-profile.json\`) or the verified target updater and native owner: <root>; the issuing node is this machine's Wire node, and --issuer WIRE_NODE_ID is needed only to name another. Ordinary updates and single-root first adoptions already run bun install without --install (\`devkit consumer-update <root>\`); --install FILE is never a bare boolean flag and names several boundaries on first adoption: {"schemaVersion":1,"packages":[{"name":"stitchdevkit","packageFile":"<path>/package.json","section":"dependencies|devDependencies"}]}. A first installation is verified by the repository's gates: ${CONSUMER_GATE_DECLARATION_PATH} when it declares them (devkit gate-declaration writes it), else the default gate of the package.json scripts check and test (with lint, build and db:generate when present). --version X.Y.Z selects a release the machine's origin serves: a consumer of the layout before 0.227 is first moved by the last release that reads it (0.227.6). --check (alias --dry-run) builds the plan without writing.`,
      input: ConsumerUpdateRunRequestSchema,
      output: ConsumerUpdateRunResultSchema,
      handler: ({ input: request }) =>
        (input.update ?? runConsumerUpdate)({
          request,
          signal: input.signal,
          onDiagnostic: (detail) => input.stderr(`${sanitizeTerminalText(detail)}\n`),
        }),
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : presentConsumerUpdate(result),
      exitCode: (result) =>
        ['applied', 'dry-run'].includes(result.status)
          ? 0
          : result.status === 'applied-action-required'
            ? ACTION_REQUIRED_EXIT
            : result.status === 'cancelled'
              ? 130
              : 1,
    }),
    defineCliCommand({
      name: 'gate-declaration',
      description: `Write ${CONSUMER_GATE_DECLARATION_PATH} for a repository that has none: <root> --scripts check,lint,test — the package.json scripts the repository checks itself with (a DevKit update runs them in this order, a site release by its own gate graph). An existing file is not rewritten; a script package.json does not have is refused.`,
      input: GateDeclarationRequestSchema,
      output: GateDeclarationResultSchema,
      handler: ({ input: request }) => writeGateDeclaration(request),
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : `✓ ${sanitizeTerminalText(result.file)}: ${result.commands.map(sanitizeTerminalText).join(', ')}\n`,
    }),
    defineCliCommand({
      name: 'dependency-store',
      description:
        'Remove from node_modules/.bun the package versions bun.lock no longer names and no link reaches: [root] [--check]. The isolated linker keeps every version it ever installed.',
      input: z.strictObject({
        root: z.string().min(1).optional(),
        check: z.boolean().optional(),
      }),
      output: DependencyStorePruneSchema,
      handler: ({ input: request }) =>
        pruneDependencyStore({
          root: request.root ?? process.cwd(),
          ...(request.check ? { check: true } : {}),
        }),
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : result.skipped !== null
            ? `Nothing examined: ${result.skipped === 'no-store' ? 'no node_modules/.bun here' : 'no bun.lock to read the store against'}.\n`
            : `✓ ${result.applied ? 'Removed' : 'Would remove'} ${result.removed.length} package version(s), ${result.kept} kept.\n`,
    }),
    defineCliCommand({
      name: 'restore',
      description:
        "Restore the consumer DevKit archive from this node's source: [root]. The signed release record in the receipt is verified with the node key and the archive against its sha256; an untouched archive is not rewritten.",
      input: z.strictObject({ root: z.string().min(1).optional() }),
      output: z.strictObject({
        status: z.enum(['current', 'restored', 'not-applicable']),
        archive: z.string().nullable(),
        version: z.string().nullable(),
        sha256: z.string().nullable(),
      }),
      handler: ({ input: request }) =>
        restoreDevkitArchive({ root: request.root ?? process.cwd() }),
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : result.status === 'not-applicable'
            ? 'The consumer has no schema 6 receipt: nothing to restore.\n'
            : `${result.status === 'restored' ? '✓ Archive restored' : '✓ Archive in place'}: ${sanitizeTerminalText(result.archive ?? '')} (${result.version ?? '?'})\n`,
    }),
    defineCliCommand({
      name: 'hosted-archive',
      description:
        "Put the DevKit archive the consumer receipt names into the stitchdevkit-archive release of its own private GitHub repository, where the hosted machines of that repository read it: [root] [--repo OWNER/NAME]. The release record and the archive are verified with this node's key and source; an archive the release already holds is not sent again.",
      input: z.strictObject({
        root: z.string().min(1).optional(),
        repo: z
          .string()
          .regex(/^[^/\s]+\/[^/\s]+$/u)
          .optional(),
      }),
      output: z.strictObject({
        status: z.enum(['published', 'current']),
        repository: z.string(),
        release: z.string(),
        asset: z.string(),
        version: z.string(),
        sha256: z.string(),
      }),
      handler: ({ input: request }) =>
        publishHostedArchive({
          root: request.root ?? process.cwd(),
          ...(request.repo ? { repository: request.repo } : {}),
        }),
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : `${result.status === 'published' ? '✓ Archive published' : '✓ Archive already in the release'}: ${sanitizeTerminalText(result.asset)} → ${sanitizeTerminalText(result.repository)} (${result.release})\n`,
    }),
    defineCliCommand({
      name: 'consumer-update-issuer',
      description:
        'Declare the local issuer: --private-key PATH --public-key PATH --origin-root PATH --wire-socket PATH --wire-node-config PATH --state-root PATH --callers NODE[,NODE]. Without flags, show the profile.',
      input: ConsumerUpdateIssuerConfigureInputSchema,
      output: ConsumerUpdateIssuerConfigureResultSchema,
      handler: ({ input: options }) => {
        const issuer = consumerUpdateIssuerProfileFromOptions(options);
        return (input.configure ?? configureConsumerUpdateIssuer)({
          ...input.location,
          ...(issuer ? { issuer } : {}),
        });
      },
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : `Consumer update issuer: ${result.status}${result.profile ? ` · ${result.profile.callers.join(', ')}` : ''}\n`,
    }),
  ];
}
