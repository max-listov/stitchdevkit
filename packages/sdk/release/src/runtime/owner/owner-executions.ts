import type { RuntimeDefinition } from '../../contract/runtime-owner.ts';
import type { RuntimeOperationOwner } from '../operation/operation.ts';
import { executeRuntimeRestart } from '../operation/restart-execution.ts';
import type { RuntimeCatalogOwner } from '../target/catalog.ts';
import type { RuntimeOwnerStartInput } from './owner-contract.ts';
import {
  RuntimeAcceptedSchema,
  type RuntimeTransitionPreview,
} from './owner-outcomes.ts';
import type { RuntimePlanner } from './owner-planning.ts';
import type { RuntimePreviews } from './owner-previews.ts';

/** The three ways a runtime owner accepts work: a desired-state transition, a restart, and a start. */
export function createRuntimeExecutions(input: {
  catalog: RuntimeCatalogOwner;
  operations: RuntimeOperationOwner;
  plan: RuntimePlanner;
  previews: RuntimePreviews;
  /** Serialises the mutations of the catalog. */
  mutate: <T>(effect: () => Promise<T>) => Promise<T>;
}) {
  const { plan, previews } = input;
  const find = async (definitionId: string) =>
    (await input.catalog.describe(definitionId)).definition;
  return {
    async executeTransition(request: {
      requestId: string;
      definitionId: string;
      expectedCatalogRevision: number;
      expectedDefinitionRevision: number;
      desired: 'running' | 'stopped';
      expectedPreviewDigest: string;
    }) {
      return input.mutate(async () => {
        const prior = await input.operations.lookupRequest(request.requestId);
        if (prior)
          return RuntimeAcceptedSchema.parse(
            prior.requestDigest === request.expectedPreviewDigest
              ? { status: 'accepted', operation: prior }
              : { status: 'idempotency-conflict', operation: prior },
          );
        const outcome = await previews.previewTransition(request);
        if (outcome.status !== 'ok')
          return RuntimeAcceptedSchema.parse({
            status: outcome.status === 'not-found' ? 'not-found' : 'stale-definition',
            reason: outcome.reason,
          });
        const preview: RuntimeTransitionPreview = outcome.preview;
        if (preview.digest !== request.expectedPreviewDigest)
          return RuntimeAcceptedSchema.parse({
            status: 'stale-definition',
            reason: 'the supplied transition preview digest is not current',
          });
        const current = await input.catalog.describe(request.definitionId);
        if (!current.definition)
          return RuntimeAcceptedSchema.parse({
            status: 'not-found',
            reason: 'runtime definition does not exist',
          });
        const definition: RuntimeDefinition = {
          ...current.definition,
          revision: preview.nextDefinitionRevision,
          actions: current.definition.actions.map((action) => ({
            ...action,
            desired: request.desired,
          })),
        };
        const accepted = await input.operations.accept({
          requestId: request.requestId,
          requestDigest: preview.digest,
          definition,
          plan: preview.plan,
          deferExecution: true,
          catalogTransition: {
            expectedCatalogRevision: preview.catalogRevision,
            fromDefinitionRevision: preview.fromDefinitionRevision,
            previewDigest: preview.digest,
          },
        });
        if (accepted.status !== 'accepted') return RuntimeAcceptedSchema.parse(accepted);
        const updated = await input.catalog.update(preview.catalogRevision, definition);
        if (updated.status !== 'ok') {
          await input.operations.abandonAccepted(
            accepted.operation.operationId,
            'catalog transition could not be committed after durable acceptance',
          );
          return RuntimeAcceptedSchema.parse({
            status: 'stale-definition',
            reason: 'catalog changed while accepting the transition',
          });
        }
        await input.operations.resumeAccepted(accepted.operation.operationId);
        return RuntimeAcceptedSchema.parse(accepted);
      });
    },
    async executeRestart(request: {
      requestId: string;
      definitionId: string;
      expectedCatalogRevision: number;
      expectedDefinitionRevision: number;
      expectedPreviewDigest: string;
    }) {
      return executeRuntimeRestart({
        request,
        catalog: input.catalog,
        operations: input.operations,
        mutate: input.mutate,
        preview: previews.previewRestart,
      });
    },
    async start(request: RuntimeOwnerStartInput) {
      const definition = await find(request.definitionId);
      if (!definition)
        return RuntimeAcceptedSchema.parse({
          status: 'not-found',
          reason: 'runtime definition does not exist',
        });
      if (definition.revision !== request.expectedDefinitionRevision)
        return RuntimeAcceptedSchema.parse({
          status: 'stale-definition',
          reason: `expected definition revision ${request.expectedDefinitionRevision}; current revision is ${definition.revision}`,
        });
      const prepared = await plan(definition);
      if (prepared.digest !== request.expectedPlanDigest)
        return RuntimeAcceptedSchema.parse({
          status: 'stale-definition',
          reason: 'the supplied plan digest is not current',
        });
      const blocked = prepared.steps.filter((step) => step.effect === 'blocked');
      if (blocked.length > 0)
        return RuntimeAcceptedSchema.parse({
          status: 'plan-blocked',
          reason: blocked
            .map((step) => `${step.actionId}: ${step.blockedReason}`)
            .join('; '),
        });
      return RuntimeAcceptedSchema.parse(
        await input.operations.accept({
          requestId: request.requestId,
          definition,
          plan: prepared,
        }),
      );
    },
  };
}
