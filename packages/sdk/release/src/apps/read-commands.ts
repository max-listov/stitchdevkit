import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import {
  DeploymentRootReadSchema,
  readAssignedDeploymentRoot,
} from '../deployment/roots.ts';
import { HostAppsSnapshotSchema } from '../host-apps/contract.ts';
import {
  HostAppFailureEventSliceSchema,
  HostAppsLogSliceSchema,
} from '../host-apps/contract-events.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { readHostAppsPresentationAsset } from '../host-apps/presentation.ts';
import {
  HostAppPresentationAssetReadInputSchema,
  HostAppPresentationAssetReadSchema,
} from '../host-apps/presentation-contract.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import {
  NodeExportInventorySchema,
  readNodeExportInventory,
} from '../node/commands/export-inventory.ts';
import { sanitizeTerminalText } from '../terminal/terminal-presentation.ts';
import type { AppsCommandContext } from './command-context.ts';
import {
  HostAppsSelectionSchema,
  HostAppsSnapshotOrSelectionSchema,
  HostAppsStreamedSchema,
} from './command-contract.ts';
import { runAppsConsole } from './console.ts';
import { followAppsLogs } from './log-follow.ts';
import {
  matchHostAppsRows,
  renderAppsEvidence,
  renderAppsSnapshot,
} from './presenters.ts';

export function appsReadCommands(context: AppsCommandContext) {
  const snapshotPresentation = (
    result: z.infer<typeof HostAppsSnapshotSchema>,
    details = false,
  ) =>
    renderAppsSnapshot(result, {
      width: context.columns?.() ?? process.stdout.columns ?? 120,
      details,
    });
  return [
    defineCliCommand({
      name: 'deployment-root',
      description: 'Read the runtime root assigned to a deployment on this node.',
      input: ReleaseObservationIdentitySchema.omit({ schemaVersion: true }),
      output: DeploymentRootReadSchema,
      handler: async ({ input }) => {
        const identity = ReleaseObservationIdentitySchema.parse({
          schemaVersion: 1,
          ...input,
        });
        const { profileFile } = hostAppsPlatformPaths({});
        const { stateRoot } = await readHostAppsProfile({ profileFile });
        return DeploymentRootReadSchema.parse({
          schema: 'deployment-root-read/v1',
          identity,
          runtimeRoot: await readAssignedDeploymentRoot(stateRoot, identity),
        });
      },
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
    defineCliCommand({
      name: 'exports',
      description:
        'Report the commands this generation exports and what the bin directory holds for each.',
      input: z.strictObject({ binRoot: z.string().min(1) }),
      output: NodeExportInventorySchema,
      handler: async ({ input }) => readNodeExportInventory(input.binRoot),
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
    defineCliCommand({
      name: 'list',
      description:
        'List active host processes. Bare apps opens the live operator console.',
      input: z.strictObject({}),
      output: z.union([HostAppsSnapshotSchema, HostAppsStreamedSchema]),
      handler: async ({ options }) => {
        if (context.interactive && !options.json && context.args.length === 0)
          return HostAppsStreamedSchema.parse({
            schema: 'host-apps-streamed/v1',
            exitCode: await runAppsConsole({
              ...context,
              operator: await context.operator(),
            }),
          });
        return (await context.operator()).snapshot();
      },
      present: ({ result, options }) =>
        result.schema === 'host-apps-streamed/v1'
          ? ''
          : options.json
            ? `${JSON.stringify(result)}\n`
            : snapshotPresentation(result),
      exitCode: (result) =>
        result.schema === 'host-apps-streamed/v1' ? result.exitCode : 0,
    }),
    defineCliCommand({
      name: 'asset',
      description:
        'Read, as base64 JSON, the picture an active release declares, by the sum apps list --json names.',
      input: HostAppPresentationAssetReadInputSchema,
      output: HostAppPresentationAssetReadSchema,
      handler: async ({ input }) =>
        readHostAppsPresentationAsset(
          await (await context.operator()).presentations(),
          input.sha256,
        ),
      present: ({ result }) => `${JSON.stringify(result)}\n`,
      exitCode: (result) =>
        result.status === 'resolved'
          ? 0
          : result.status === 'presentation-asset-unknown'
            ? 2
            : 1,
    }),
    defineCliCommand({
      name: 'status',
      description: 'Show one exact application or process.',
      input: z.strictObject({ target: z.string().min(1) }),
      output: HostAppsSnapshotOrSelectionSchema,
      handler: async ({ input }) => {
        const snapshot = await (await context.operator()).snapshot();
        const rows = matchHostAppsRows(snapshot, input.target);
        if (rows.length !== 1)
          return HostAppsSelectionSchema.parse({
            status: rows.length ? 'ambiguous-target' : 'not-found',
          });
        return { ...snapshot, rows };
      },
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : 'status' in result
            ? `apps status: ${result.status} · use an exact selector from apps list\n`
            : snapshotPresentation(result, true),
      exitCode: (result) => ('status' in result ? 2 : 0),
    }),
    defineCliCommand({
      name: 'top',
      description: 'Sort processes by measured current memory.',
      input: z.strictObject({}),
      output: HostAppsSnapshotSchema,
      handler: async () => {
        const snapshot = await (await context.operator()).snapshot();
        return {
          ...snapshot,
          rows: [...snapshot.rows].sort(
            (left, right) =>
              (right.memoryCurrentBytes ?? -1) - (left.memoryCurrentBytes ?? -1) ||
              left.selector.localeCompare(right.selector),
          ),
        };
      },
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : snapshotPresentation(result),
      exitCode: () => 0,
    }),
    defineCliCommand({
      name: 'logs',
      description: 'Read bounded cursor logs; --follow streams explicit slices.',
      input: z.strictObject({
        target: z.string().min(1),
        lines: z.number().int().positive().max(1_000).default(100),
        follow: z.boolean().default(false),
        cursor: z.string().min(1).max(128).optional(),
      }),
      output: z.union([HostAppsLogSliceSchema, HostAppsStreamedSchema]),
      handler: async ({ input, options }) =>
        input.follow
          ? HostAppsStreamedSchema.parse({
              schema: 'host-apps-streamed/v1',
              exitCode: await followAppsLogs(context, { ...input, json: options.json }),
            })
          : (await context.operator()).logSlice(input.target, input.lines, input.cursor),
      present: ({ result, options }) =>
        result.schema === 'host-apps-streamed/v1'
          ? ''
          : options.json
            ? `${JSON.stringify(result)}\n`
            : result.status === 'ok'
              ? `${result.lines.map(sanitizeTerminalText).join('\n')}${result.lines.length ? '\n' : ''}`
              : `${result.status}: ${'reason' in result ? result.reason : 'cursor-expired'} · rerun without --cursor to reload\n`,
      exitCode: (result) =>
        result.schema === 'host-apps-streamed/v1'
          ? result.exitCode
          : result.status === 'ok'
            ? 0
            : 1,
    }),
    defineCliCommand({
      name: 'failures',
      description: 'Read durable terminal and recovery evidence for one process.',
      input: z.strictObject({
        target: z.string().min(1),
        limit: z.number().int().positive().max(1_000).default(100),
        cursor: z.string().min(1).max(128).optional(),
      }),
      output: HostAppFailureEventSliceSchema,
      handler: async ({ input }) =>
        (await context.operator()).failureEventSlice(
          input.target,
          input.limit,
          input.cursor,
        ),
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : renderAppsEvidence(result),
      exitCode: (result) => (result.status === 'ok' ? 0 : 1),
    }),
  ];
}
