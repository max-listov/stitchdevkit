import { defineCliCommand } from 'stitchkit/cli';
import { AppError } from 'stitchkit/contract';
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
import { isValidLogSinceQuery } from '../host-apps/log-query.ts';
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
import {
  followMultiTargetAppsLogs,
  HostAppsMultiLogsResultSchema,
  readMultiTargetAppsLogs,
  resolveAppsTargetRows,
} from './cli-control-actions.ts';
import type { AppsCommandContext } from './command-context.ts';
import {
  HostAppsSelectionSchema,
  HostAppsSnapshotOrSelectionSchema,
  HostAppsStreamedSchema,
} from './command-contract.ts';
import { runAppsConsole } from './console.ts';
import { APPS_NODE_ALIAS_PATTERN } from './console-config.ts';
import { measuredRowMetric } from './console-metrics.ts';
import type { AppsNodeActivity } from './console-telemetry.ts';
import { followAppsLogs } from './log-follow.ts';
import {
  matchHostAppsRows,
  renderAppsEvidence,
  renderAppsSnapshot,
} from './presenters.ts';

export function appsReadCommands(context: AppsCommandContext) {
  let latestActivity: AppsNodeActivity | undefined;
  const snapshotPresentation = (
    result: z.infer<typeof HostAppsSnapshotSchema>,
    options: { readonly details?: boolean } = {},
  ) =>
    renderAppsSnapshot(result, {
      ...(options.details !== undefined ? { details: options.details } : {}),
      ...(latestActivity ? { activity: latestActivity } : {}),
    });
  const readSnapshotWithOptionalActivity = async (json: boolean) => {
    latestActivity = undefined;
    const operator = await context.operator();
    if (json || !context.readNodeActivity) return operator.snapshot();
    const [snapshot, activity] = await Promise.all([
      operator.snapshot(),
      // tolerates: optional node-activity telemetry failure leaves plain snapshot rendering intact.
      context.readNodeActivity({ timeoutMs: 3_500 }).catch(() => undefined),
    ]);
    latestActivity = activity;
    return snapshot;
  };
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
        'List local host processes. Use bare apps in a terminal for --node and --overlay.',
      input: z.strictObject({
        node: z.string().regex(APPS_NODE_ALIAS_PATTERN).optional(),
        overlay: z.boolean().default(false),
      }),
      output: z.union([HostAppsSnapshotSchema, HostAppsStreamedSchema]),
      handler: async ({ input, options }) => {
        const explicitListSubcommand = context.args[0] === 'list';
        if (
          context.interactive &&
          !options.json &&
          !options.view &&
          !explicitListSubcommand
        )
          return HostAppsStreamedSchema.parse({
            schema: 'host-apps-streamed/v1',
            exitCode: await runAppsConsole({
              ...context,
              ...(input.node ? { initialNode: input.node } : {}),
              ...(input.overlay ? { initialOverlay: true } : {}),
              operator: await context.operator(),
            }),
          });
        if (input.overlay || (input.node && input.node !== 'local')) {
          throw new AppError('APPS_CONSOLE_REQUIRED', {
            status: 400,
            message: 'A process list can only show this node.',
            hint: 'Use apps --node <alias> or apps --overlay in an interactive terminal.',
          });
        }
        return readSnapshotWithOptionalActivity(options.json);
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
      handler: async ({ input, options }) => {
        const snapshot = await readSnapshotWithOptionalActivity(options.json);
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
            : snapshotPresentation(result, { details: true }),
      exitCode: (result) => ('status' in result ? 2 : 0),
    }),
    defineCliCommand({
      name: 'top',
      description: 'Sort processes by measured current memory.',
      input: z.strictObject({}),
      output: HostAppsSnapshotSchema,
      handler: async ({ options }) => {
        const snapshot = await readSnapshotWithOptionalActivity(options.json);
        return {
          ...snapshot,
          rows: [...snapshot.rows].sort(
            (left, right) =>
              (measuredRowMetric(right, 'memoryCurrentBytes') ?? -1) -
                (measuredRowMetric(left, 'memoryCurrentBytes') ?? -1) ||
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
      description:
        'Read bounded logs for a target, deployment, or project; --follow streams live.',
      input: z.strictObject({
        target: z.string().min(1),
        lines: z.number().int().positive().max(1_000).default(100),
        follow: z.boolean().default(false),
        cursor: z.string().min(1).max(128).optional(),
        since: z
          .string()
          .min(1)
          .max(128)
          .refine(isValidLogSinceQuery, {
            message:
              'Expected ISO-8601 timestamp with timezone (e.g. 2026-12-11T12:00:00Z) or compact duration (e.g. 30s, 15m, 1h, 2d).',
          })
          .optional(),
        match: z.string().min(1).max(512).optional(),
      }),
      output: z.union([
        HostAppsLogSliceSchema,
        HostAppsMultiLogsResultSchema,
        HostAppsStreamedSchema,
      ]),
      handler: async ({ input, options }) => {
        const operator = await context.operator();
        if (input.follow) {
          let followTarget = input.target;
          if (input.cursor === undefined) {
            const snapshot = await operator.snapshot();
            const matchedRows = resolveAppsTargetRows(snapshot, input.target);
            if (matchedRows.length > 1) {
              return HostAppsStreamedSchema.parse({
                schema: 'host-apps-streamed/v1',
                exitCode: await followMultiTargetAppsLogs({
                  context,
                  target: input.target,
                  rows: matchedRows,
                  lines: input.lines,
                  ...(input.since !== undefined ? { since: input.since } : {}),
                  ...(input.match !== undefined ? { match: input.match } : {}),
                  json: options.json,
                }),
              });
            }
            if (matchedRows.length === 1 && matchedRows[0] !== undefined) {
              followTarget = matchedRows[0].selector;
            }
          }
          return HostAppsStreamedSchema.parse({
            schema: 'host-apps-streamed/v1',
            exitCode: await followAppsLogs(context, {
              ...input,
              target: followTarget,
              json: options.json,
            }),
          });
        }
        const singleSlice = await operator.logSlice(
          input.target,
          input.lines,
          input.cursor,
          {
            ...(input.since !== undefined ? { since: input.since } : {}),
            ...(input.match !== undefined ? { match: input.match } : {}),
          },
        );
        if (
          input.cursor === undefined &&
          singleSlice.status === 'unavailable' &&
          (singleSlice.reason === 'target-unavailable' ||
            singleSlice.reason === 'ambiguous-target')
        ) {
          const snapshot = await operator.snapshot();
          const matchedRows = resolveAppsTargetRows(snapshot, input.target);
          if (matchedRows.length === 1 && matchedRows[0] !== undefined) {
            return await operator.logSlice(
              matchedRows[0].selector,
              input.lines,
              input.cursor,
              {
                ...(input.since !== undefined ? { since: input.since } : {}),
                ...(input.match !== undefined ? { match: input.match } : {}),
              },
            );
          }
          if (matchedRows.length > 1) {
            return await readMultiTargetAppsLogs({
              context,
              target: input.target,
              rows: matchedRows,
              lines: input.lines,
              ...(input.since !== undefined ? { since: input.since } : {}),
              ...(input.match !== undefined ? { match: input.match } : {}),
            });
          }
        }
        return singleSlice;
      },
      present: ({ result, options }) => {
        if (result.schema === 'host-apps-streamed/v1') return '';
        if (options.json) return `${JSON.stringify(result)}\n`;
        if (result.schema === 'host-apps-multi-logs/v1') {
          return result.status === 'ok'
            ? `${result.lines.map(sanitizeTerminalText).join('\n')}${result.lines.length ? '\n' : ''}`
            : `unavailable: could not read logs for ${sanitizeTerminalText(result.target)}\n`;
        }
        return result.status === 'ok'
          ? `${result.lines.map(sanitizeTerminalText).join('\n')}${result.lines.length ? '\n' : ''}`
          : `${result.status}: ${'reason' in result ? result.reason : 'cursor-expired'} · rerun without --cursor to reload\n`;
      },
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
