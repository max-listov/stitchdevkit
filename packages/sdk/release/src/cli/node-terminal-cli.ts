import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import packageMetadata from '../../../package.json' with { type: 'json' };
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import type { configureConsumerUpdateIssuer } from '../consumer-update/authority-configure.ts';
import {
  bareConsumerUpdateInstallRefusal,
  consumerUpdateCliCommands,
} from '../consumer-update/cli.ts';
import type { runConsumerUpdate } from '../consumer-update/run.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { readInstalledAppsVersion } from '../node/commands/export-inventory.ts';
import { applyDevStandNextCacheRetention } from '../node/dev-stands/next-cache-apply.ts';
import { planDevStandNextCacheRetention } from '../node/dev-stands/next-cache-retention.ts';
import {
  type DevStandNextCachePlan,
  DevStandNextCachePlanSchema,
  type DevStandNextCacheReceipt,
  DevStandNextCacheReceiptSchema,
} from '../node/dev-stands/next-cache-schema.ts';
import { standPausesCliCommand } from '../node/memory/stand-pauses-cli.ts';
import {
  DevkitBriefStatusSchema,
  readDevkitBriefStatus,
  renderDevkitBriefStatus,
} from '../node/update/brief-status.ts';
import { nodeUpdateCancellation } from '../node/update/cancellation.ts';
import {
  configureNodeUpdateSource,
  NodeUpdateSourceResultSchema,
} from '../node/update/configuration.ts';
import {
  describeNodeUpdateSource,
  NodeUpdateAbsolutePathSchema,
  type NodeUpdateEvent,
  NodeUpdateResultSchema,
  nodeUpdateExitCode,
} from '../node/update/contract.ts';
import {
  holdNodeSurface,
  NodeSurfaceHoldSchema,
  releaseNodeSurfaceHold,
} from '../node/update/hold.ts';
import {
  NODE_UPDATE_STAGE_TITLES,
  renderNodeUpdateResult,
} from '../node/update/presentation.ts';
import { normalizeGithubRepository } from '../node/update/source-github-releases.ts';
import { nodeUpdateHttpBase } from '../node/update/source-http.ts';
import { NodeUpdateStatusSchema, readNodeUpdateStatus } from '../node/update/status.ts';
import { renderNodeUpdateStatus } from '../node/update/status-presentation.ts';
import { runNodeUpdate } from '../node/update/update.ts';
import type { NodeUpdateInput } from '../node/update/update-lifecycle.ts';
import {
  applyLocalCheckCacheRetention,
  type LocalCheckCachePlan,
  LocalCheckCachePlanSchema,
  type LocalCheckCacheReceipt,
  LocalCheckCacheReceiptSchema,
  planLocalCheckCacheRetention,
} from '../runner/local-check-cache.ts';
import { runTerminalCli } from '../terminal/terminal-cli.ts';
import {
  formatTerminalBytes,
  sanitizeTerminalText,
  terminalCapabilities,
} from '../terminal/terminal-presentation.ts';
import { createTerminalProgress } from '../terminal/terminal-progress.ts';
import { delegatedHelpCommands } from './delegated-help.ts';

const UpdateInputSchema = z.strictObject({
  check: z.boolean().optional(),
  runtime: NodeUpdateAbsolutePathSchema.optional(),
});
const ResumeResultSchema = z.strictObject({
  schema: z.literal('node-update-resume/v1'),
  released: z.boolean(),
});
const SourceInputSchema = z
  .strictObject({
    local: NodeUpdateAbsolutePathSchema.optional(),
    'ssh-host': z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/)
      .optional(),
    'ssh-root': NodeUpdateAbsolutePathSchema.optional(),
    url: z
      .url({ protocol: /^https?$/ })
      .max(2048)
      .optional(),
    'github-releases': z
      .string()
      .regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/)
      .optional(),
    'public-key': NodeUpdateAbsolutePathSchema.optional(),
    'root-public-key': NodeUpdateAbsolutePathSchema.optional(),
  })
  .superRefine((input, context) => {
    if ((input['ssh-host'] === undefined) !== (input['ssh-root'] === undefined))
      context.addIssue({
        code: 'custom',
        message: 'ssh-host and ssh-root are given together',
      });
    if (input['public-key'] !== undefined && input['github-releases'] === undefined)
      context.addIssue({
        code: 'custom',
        message: 'public-key is only used with github-releases',
      });
    if (input['root-public-key'] !== undefined && input['github-releases'] === undefined)
      context.addIssue({
        code: 'custom',
        message: 'root-public-key is only used with github-releases',
      });
    if (input['public-key'] !== undefined && input['root-public-key'] !== undefined)
      context.addIssue({
        code: 'custom',
        message: 'public-key and root-public-key are mutually exclusive',
      });
    if (
      [input.local, input['ssh-host'], input.url, input['github-releases']].filter(
        Boolean,
      ).length > 1
    )
      context.addIssue({
        code: 'custom',
        message: 'give one source: local, ssh, url or github-releases',
      });
  });

/** A plan file is a few entries per project; anything larger is not one. */
const LOCAL_CHECK_CACHE_PLAN_MAX_BYTES = 4 * 1024 * 1024;

function renderLocalCheckCachePlan(plan: LocalCheckCachePlan): string {
  const expired = plan.entries.filter((entry) => entry.verdict === 'expired');
  return (
    `local-check cache: ${plan.root}\n` +
    plan.entries
      .map(
        (entry) =>
          `${entry.verdict === 'expired' ? '−' : entry.verdict === 'fresh' ? '·' : '!'} ${sanitizeTerminalText(entry.name)} · ${entry.verdict}${entry.reason ? ` (${entry.reason})` : ''} · ${formatTerminalBytes(entry.bytes)} · last used ${entry.lastUsedAt ?? '—'}\n`,
      )
      .join('') +
    `${expired.length} expired, ${formatTerminalBytes(expired.reduce((sum, entry) => sum + entry.bytes, 0))}; apply: devkit local-check-cache-apply --plan <file of this plan as --json>\n`
  );
}

function renderLocalCheckCacheReceipt(receipt: LocalCheckCacheReceipt): string {
  return `${receipt.entries
    .map(
      (entry) =>
        `${entry.outcome === 'removed' ? '✓' : entry.outcome === 'refused' ? '!' : '·'} ${sanitizeTerminalText(entry.name)} · ${entry.outcome}${entry.reason ? ` (${entry.reason})` : ''}\n`,
    )
    .join('')}removed ${formatTerminalBytes(receipt.removedBytes)}\n`;
}

function renderDevStandNextCachePlan(plan: DevStandNextCachePlan): string {
  const expired = plan.entries.filter((entry) => entry.verdict === 'expired');
  const maxAgeHours = Math.round(plan.maxAgeMs / 3_600_000);
  return (
    `dev-stand next cache (max age ${maxAgeHours} h):\n` +
    plan.entries
      .map(
        (entry) =>
          `${entry.verdict === 'expired' ? '−' : entry.verdict === 'fresh' ? '·' : '!'} ${sanitizeTerminalText(entry.standId)} · ${sanitizeTerminalText(entry.relativePath)} · ${entry.verdict}${entry.reason ? ` (${entry.reason})` : ''} · ${formatTerminalBytes(entry.bytes)} · last used ${entry.lastUsedAt ?? '—'}\n`,
      )
      .join('') +
    `${expired.length} expired, ${formatTerminalBytes(expired.reduce((sum, entry) => sum + entry.bytes, 0))}; apply: devkit dev-stand-next-cache-apply --plan <file of this plan as --json>\n`
  );
}

function renderDevStandNextCacheReceipt(receipt: DevStandNextCacheReceipt): string {
  return `${receipt.entries
    .map(
      (entry) =>
        `${entry.outcome === 'removed' ? '✓' : entry.outcome === 'refused' ? '!' : '·'} ${sanitizeTerminalText(entry.standId)} · ${sanitizeTerminalText(entry.relativePath)} · ${entry.outcome}${entry.reason ? ` (${entry.reason})` : ''}\n`,
    )
    .join('')}removed ${formatTerminalBytes(receipt.removedBytes)}\n`;
}

/** Run the node-controller terminal CLI commands (status, update, source, hold, resume, consumer-update, help). */
const StatusInputSchema = z.strictObject({
  brief: z
    .boolean()
    .default(false)
    .describe(
      'One line for a program that installs products: version, services, held updates',
    ),
});
/** The full status, or the brief one `--brief` asks for. */
export const DevkitStatusOutputSchema = z.union([
  NodeUpdateStatusSchema,
  DevkitBriefStatusSchema,
]);

export async function runDevkitNodeTerminalCli(input: {
  args: string[];
  env?: Readonly<Record<string, string | undefined>>;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  signal?: AbortSignal;
  update?: typeof runNodeUpdate;
  consumerUpdate?: typeof runConsumerUpdate;
  consumerIssuerConfigure?: typeof configureConsumerUpdateIssuer;
  location?: Pick<NodeUpdateInput, 'platform' | 'targetRoot' | 'homeDirectory'>;
}): Promise<number> {
  const bareInstallRefusal = bareConsumerUpdateInstallRefusal(input.args);
  if (bareInstallRefusal !== null) {
    input.stderr(
      `devkit: ${sanitizeTerminalText(bareInstallRefusal)}\nNext: devkit consumer-update <root>\n`,
    );
    return 2;
  }
  const cancellation = nodeUpdateCancellation(input.signal);
  const signal = cancellation.signal;
  let exitCode = 0;
  const commands = [
    ...consumerUpdateCliCommands({
      signal,
      stderr: input.stderr,
      update: input.consumerUpdate,
      configure: input.consumerIssuerConfigure,
      location: input.location,
    }),
    ...delegatedHelpCommands(),
    defineCliCommand({
      name: 'status',
      description:
        'Show the installed version, source, freshness, services and the last result without fetching a release. --brief answers an installer in one line and always exits 0.',
      input: StatusInputSchema,
      output: DevkitStatusOutputSchema,
      handler: ({ input: options }) =>
        options.brief
          ? readDevkitBriefStatus(input.location)
          : readNodeUpdateStatus({ ...input.location, signal }),
      exitCode: (result) =>
        'selfVerification' in result && result.selfVerification === 'failed' ? 1 : 0,
      present: ({ result, options }) => {
        if (options.json) return `${JSON.stringify(result)}\n`;
        return 'selfVerification' in result
          ? renderNodeUpdateStatus(result)
          : renderDevkitBriefStatus(result);
      },
    }),
    defineCliCommand({
      name: 'update',
      description:
        'Update DevKit and verify the result. --check checks without installing.',
      input: UpdateInputSchema,
      output: NodeUpdateResultSchema,
      handler: async ({ input: options, options: cli }) => {
        const progress =
          cli.json || cli.quiet
            ? null
            : createTerminalProgress({
                write: input.stderr,
                onError: (error) => cancellation.abort(error),
                capabilities: terminalCapabilities({
                  stdoutTty: Boolean(process.stderr.isTTY),
                  ...(input.env ? { env: input.env } : {}),
                }),
              });
        try {
          return await (input.update ?? runNodeUpdate)({
            ...input.location,
            request: {
              mode: options.check ? 'check' : 'apply',
              ...(options.runtime ? { runtime: options.runtime } : {}),
            },
            signal,
            ...(progress
              ? {
                  onEvent: (event: NodeUpdateEvent) => {
                    if (event.state === 'started')
                      progress.start(NODE_UPDATE_STAGE_TITLES[event.stage]);
                    else progress.complete(NODE_UPDATE_STAGE_TITLES[event.stage]);
                  },
                }
              : {}),
          });
        } finally {
          progress?.close();
        }
      },
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : renderNodeUpdateResult(result),
      exitCode: nodeUpdateExitCode,
    }),
    defineCliCommand({
      name: 'source',
      description:
        'Declare the delivery once: --github-releases <owner/repo> [--public-key <file> | --root-public-key <file>], --url <HTTPS address of the store>, --local /store or --ssh-host HOST --ssh-root /store. Without flags, show the source.',
      input: SourceInputSchema,
      output: NodeUpdateSourceResultSchema,
      handler: ({ input: options }) =>
        configureNodeUpdateSource({
          ...input.location,
          ...(options['github-releases']
            ? {
                source: {
                  kind: 'github-releases',
                  repository: normalizeGithubRepository(options['github-releases']),
                  ...(options['public-key']
                    ? { publicKeyFile: options['public-key'] }
                    : {}),
                  ...(options['root-public-key']
                    ? { rootPublicKeyFile: options['root-public-key'] }
                    : {}),
                },
              }
            : options.url
              ? { source: { kind: 'http', url: nodeUpdateHttpBase(options.url).href } }
              : options.local
                ? { source: { kind: 'local', root: options.local } }
                : options['ssh-host'] && options['ssh-root']
                  ? {
                      source: {
                        kind: 'ssh',
                        host: options['ssh-host'],
                        root: options['ssh-root'],
                      },
                    }
                  : {}),
        }),
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : result.source
            ? `✓ Source ${result.status === 'configured' ? 'configured' : 'declared'}: ${sanitizeTerminalText(describeNodeUpdateSource(result.source))}\nNext command: devkit update\n`
            : 'No delivery source is configured. See devkit source --help.\n',
    }),
    defineCliCommand({
      name: 'local-check-cache-plan',
      description:
        'Plan the removal of local-check cache older than 72 h; changes nothing, and with --json prints the plan for apply.',
      input: z.strictObject({}),
      output: LocalCheckCachePlanSchema,
      handler: () => planLocalCheckCacheRetention(),
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : renderLocalCheckCachePlan(result),
    }),
    defineCliCommand({
      name: 'local-check-cache-apply',
      description:
        'Apply an unchanged local-check cache plan: --plan <file>; everything is checked again before removal.',
      input: z.strictObject({ plan: NodeUpdateAbsolutePathSchema }),
      output: LocalCheckCacheReceiptSchema,
      handler: async ({ input: options }) =>
        applyLocalCheckCacheRetention(
          JSON.parse(
            await readBoundedRegularFile(options.plan, LOCAL_CHECK_CACHE_PLAN_MAX_BYTES),
          ),
        ),
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : renderLocalCheckCacheReceipt(result),
    }),
    defineCliCommand({
      name: 'dev-stand-next-cache-plan',
      description:
        'Plan the removal of stale .next/dev and .next/diagnostics caches of stopped dev stands; changes nothing, and with --json prints the plan for apply.',
      input: z.strictObject({
        'max-age-hours': z.coerce.number().int().min(0).max(8_760).optional(),
      }),
      output: DevStandNextCachePlanSchema,
      handler: ({ input: options }) =>
        planDevStandNextCacheRetention(
          options['max-age-hours'] === undefined
            ? {}
            : { maxAgeMs: options['max-age-hours'] * 3_600_000 },
        ),
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : renderDevStandNextCachePlan(result),
    }),
    defineCliCommand({
      name: 'dev-stand-next-cache-apply',
      description:
        'Apply an unchanged dev-stand Next.js cache plan: --plan <file>; re-checks stand status, lock, active runs, and /proc before removal.',
      input: z.strictObject({ plan: NodeUpdateAbsolutePathSchema }),
      output: DevStandNextCacheReceiptSchema,
      handler: async ({ input: options }) =>
        applyDevStandNextCacheRetention(
          JSON.parse(
            await readBoundedRegularFile(options.plan, LOCAL_CHECK_CACHE_PLAN_MAX_BYTES),
          ),
        ),
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : renderDevStandNextCacheReceipt(result),
    }),
    defineCliCommand({
      name: 'hold',
      description: 'Hold updates, with a reason.',
      input: z.strictObject({ reason: z.string().min(1).max(512) }),
      output: NodeSurfaceHoldSchema,
      handler: async ({ input: options }) => {
        const paths = hostAppsPlatformPaths(input.location ?? {});
        return holdNodeSurface({
          stateRoot: paths.stateRoot,
          reason: options.reason,
          version: await readInstalledAppsVersion(paths.libraryRoot),
        });
      },
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : `! Updates held: ${sanitizeTerminalText(result.reason)}\nAllow updates: devkit resume\n`,
    }),
    defineCliCommand({
      name: 'resume',
      description: 'Release the hold on updates.',
      input: z.strictObject({}),
      output: ResumeResultSchema,
      handler: async () =>
        ResumeResultSchema.parse({
          schema: 'node-update-resume/v1',
          released: await releaseNodeSurfaceHold(
            hostAppsPlatformPaths(input.location ?? {}).stateRoot,
          ),
        }),
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : result.released
            ? '✓ The hold is released.\n'
            : '✓ Updates are already allowed.\n',
    }),
    standPausesCliCommand({ location: input.location }),
  ];
  try {
    await runTerminalCli({
      name: 'devkit',
      title: 'DevKit',
      version: packageMetadata.version,
      commands,
      argv:
        input.args[0] === 'consumer-update'
          ? input.args.map((argument) =>
              argument === '--dry-run' ? '--check' : argument,
            )
          : input.args,
      stdout: input.stdout,
      stderr: input.stderr,
      commandSettings: {
        hold: { positionals: ['reason'] },
        'stand-pauses': { positionals: ['stand'] },
        'consumer-update': { positionals: ['root'] },
        'dependency-store': { positionals: ['root'] },
        'gate-declaration': { positionals: ['root'] },
        restore: { positionals: ['root'] },
      },
      exit: (code) => {
        exitCode = code;
      },
    });
    return exitCode;
  } finally {
    cancellation.dispose();
  }
}
