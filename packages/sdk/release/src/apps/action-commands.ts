import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import {
  HostAppsReconcileReceiptSchema,
  HostAppsRestartResultSchema,
} from '../host-apps/contract-events.ts';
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
      name: 'restart',
      description: 'Restart an exact process and wait for declared readiness.',
      input: z.strictObject({ target: z.string().min(1) }),
      output: HostAppsRestartResultSchema,
      handler: async ({ input }) => {
        const abort = new AbortController();
        const cancel = () => abort.abort();
        const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];
        for (const signal of signals) process.on(signal, cancel);
        try {
          return await (await context.operator()).restart(input.target, undefined, {
            signal: abort.signal,
            timeoutMs: 300_000,
          });
        } finally {
          for (const signal of signals) process.off(signal, cancel);
        }
      },
      present: ({ result, options }) =>
        options.json ? `${JSON.stringify(result)}\n` : renderAppsEvidence(result),
      exitCode: (result) =>
        result.status === 'restarted' ? 0 : result.status === 'cancelled' ? 130 : 1,
    }),
  ];
}
