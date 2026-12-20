import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { HostAppsReconcileReceiptSchema } from '../host-apps/contract-events.ts';
import {
  HostAppsIdentityCutoverExecuteRequestSchema,
  HostAppsIdentityCutoverExecuteResultSchema,
  HostAppsIdentityCutoverPreviewSchema,
  HostAppsIdentityCutoverRequestSchema,
} from '../host-apps/identity-cutover-contract.ts';
import {
  ResidentAuditLookupInputSchema,
  ResidentAuditLookupSchema,
  readResidentAudit,
} from '../node/resident/read-audit.ts';
import {
  executeAppsControlAction,
  executeAppsRestart,
  HostAppsControlBatchResultSchema,
  HostAppsRestartOrControlResultSchema,
  renderAppsControlBatchResult,
} from './cli-control-actions.ts';
import type { AppsCommandContext } from './command-context.ts';
import {
  AbsoluteJsonFileSchema,
  HostAppsDoctorSchema,
  HostAppsEventEvidenceSchema,
  hostAppsDoctor,
  readJsonRequest,
} from './command-contract.ts';
import { renderAppsEvidence } from './presenters.ts';

export function appsActionCommands(context: AppsCommandContext) {
  return [
    defineCliCommand({
      name: 'audit',
      description: 'Read one resident diagnostic as the local audit owner.',
      input: ResidentAuditLookupInputSchema,
      output: ResidentAuditLookupSchema,
      handler: ({ input }) => readResidentAudit(input),
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : renderAppsEvidence(result),
      exitCode: (result) => (result.status === 'found' ? 0 : 1),
    }),
    defineCliCommand({
      name: 'events',
      description: 'Read bounded operator event evidence.',
      input: z.strictObject({ target: z.string().min(1).optional() }),
      output: HostAppsEventEvidenceSchema,
      handler: async ({ input }) =>
        (await context.operator()).eventEvidence(input.target),
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify({ schema: 'host-apps-events/v1', ...result })}\n`
          : renderAppsEvidence(result),
      exitCode: (result) => (result.status === 'ok' ? 0 : 1),
    }),
    defineCliCommand({
      name: 'doctor',
      description: 'Check inventory, declared readiness and restart intents.',
      input: z.strictObject({}),
      output: HostAppsDoctorSchema,
      handler: async () => hostAppsDoctor(await context.operator()),
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : renderAppsEvidence(result),
      exitCode: (result) => (result.status === 'ok' ? 0 : 1),
    }),
    defineCliCommand({
      name: 'reconcile',
      description: 'Reconcile the declared host application inventory.',
      input: z.strictObject({}),
      output: HostAppsReconcileReceiptSchema,
      handler: async () => (await context.operator()).reconcile(),
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : renderAppsEvidence(result),
      exitCode: (result) => (result.outcome === 'ok' ? 0 : 1),
    }),
    defineCliCommand({
      name: 'identity-cutover-preview',
      description: 'Preview one revision-bound deployment identity cutover.',
      input: z.strictObject({ requestFile: AbsoluteJsonFileSchema }),
      output: HostAppsIdentityCutoverPreviewSchema,
      handler: async ({ input }) => {
        const request = HostAppsIdentityCutoverRequestSchema.parse(
          await readJsonRequest(input.requestFile),
        );
        return (await context.operator()).identityCutoverPreview(request);
      },
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : renderAppsEvidence(result),
      exitCode: (result) => (result.status === 'ready' ? 0 : 1),
    }),
    defineCliCommand({
      name: 'identity-cutover-execute',
      description: 'Execute one accepted deployment identity cutover.',
      input: z.strictObject({ requestFile: AbsoluteJsonFileSchema }),
      output: HostAppsIdentityCutoverExecuteResultSchema,
      handler: async ({ input }) => {
        const request = HostAppsIdentityCutoverExecuteRequestSchema.parse(
          await readJsonRequest(input.requestFile),
        );
        return (await context.operator()).identityCutoverExecute(request);
      },
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : renderAppsEvidence(result),
      exitCode: (result) =>
        result.status === 'committed' || result.status === 'replayed' ? 0 : 1,
    }),
    defineCliCommand({
      name: 'start',
      description:
        'Start a project, deployment, or process target and wait for readiness.',
      input: z.strictObject({ target: z.string().min(1) }),
      output: HostAppsControlBatchResultSchema,
      handler: async ({ input }) => {
        const abort = new AbortController();
        const cancel = () => abort.abort();
        const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
        for (const signal of signals) process.on(signal, cancel);
        try {
          return await executeAppsControlAction({
            context,
            action: 'start',
            target: input.target,
            signal: abort.signal,
          });
        } finally {
          for (const signal of signals) process.off(signal, cancel);
        }
      },
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : renderAppsControlBatchResult(result),
      exitCode: (result) =>
        result.status === 'ok' ? 0 : result.status === 'cancelled' ? 130 : 1,
    }),
    defineCliCommand({
      name: 'stop',
      description:
        'Stop a project, deployment, or process target (keeps releases stopped across reconcile).',
      input: z.strictObject({
        target: z.string().min(1),
        persist: z.boolean().default(false),
      }),
      output: HostAppsControlBatchResultSchema,
      handler: async ({ input }) => {
        const abort = new AbortController();
        const cancel = () => abort.abort();
        const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
        for (const signal of signals) process.on(signal, cancel);
        try {
          return await executeAppsControlAction({
            context,
            action: 'stop',
            target: input.target,
            persist: input.persist,
            signal: abort.signal,
          });
        } finally {
          for (const signal of signals) process.off(signal, cancel);
        }
      },
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : renderAppsControlBatchResult(result),
      exitCode: (result) =>
        result.status === 'ok' ? 0 : result.status === 'cancelled' ? 130 : 1,
    }),
    defineCliCommand({
      name: 'restart',
      description:
        'Restart a project, deployment, or process target and wait for declared readiness.',
      input: z.strictObject({ target: z.string().min(1) }),
      output: HostAppsRestartOrControlResultSchema,
      handler: async ({ input }) => {
        const abort = new AbortController();
        const cancel = () => abort.abort();
        const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
        for (const signal of signals) process.on(signal, cancel);
        try {
          return await executeAppsRestart({
            context,
            target: input.target,
            signal: abort.signal,
          });
        } finally {
          for (const signal of signals) process.off(signal, cancel);
        }
      },
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : 'schema' in result
            ? renderAppsControlBatchResult(result)
            : renderAppsEvidence(result),
      exitCode: (result) => {
        if ('schema' in result) {
          return result.status === 'ok' ? 0 : result.status === 'cancelled' ? 130 : 1;
        }
        return result.status === 'restarted'
          ? 0
          : result.status === 'cancelled'
            ? 130
            : 1;
      },
    }),
  ];
}
