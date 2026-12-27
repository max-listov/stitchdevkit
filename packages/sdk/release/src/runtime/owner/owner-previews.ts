import { canonicalDigest } from '../../../../src/canonical-json.ts';
import type { RuntimeDefinition } from '../../contract/runtime-owner.ts';
import { createRuntimeRestartPreview } from '../operation/restart-preview.ts';
import type { RuntimeCatalogOwner } from '../target/catalog.ts';
import { RuntimePlanError } from '../target/plan.ts';
import {
  RuntimeRestartPreviewOutcomeSchema,
  RuntimeTransitionPreviewOutcomeSchema,
  RuntimeTransitionPreviewSchema,
} from './owner-outcomes.ts';
import type { RuntimePlanner } from './owner-planning.ts';

/** The previews of a desired state and of a restart: what would be planned, and the digest that fences it. */
export function createRuntimePreviews(input: {
  catalog: RuntimeCatalogOwner;
  plan: RuntimePlanner;
}) {
  const { plan } = input;
  async function previewTransition(request: {
    definitionId: string;
    expectedCatalogRevision: number;
    expectedDefinitionRevision: number;
    desired: 'running' | 'stopped';
  }) {
    const current = await input.catalog.describe(request.definitionId);
    if (!current.definition)
      return RuntimeTransitionPreviewOutcomeSchema.parse({
        status: 'not-found',
        reason: 'runtime definition does not exist',
      });
    if (current.catalogRevision !== request.expectedCatalogRevision)
      return RuntimeTransitionPreviewOutcomeSchema.parse({
        status: 'stale-catalog',
        reason: `expected catalog revision ${request.expectedCatalogRevision}; current revision is ${current.catalogRevision}`,
      });
    if (current.definition.revision !== request.expectedDefinitionRevision)
      return RuntimeTransitionPreviewOutcomeSchema.parse({
        status: 'stale-definition',
        reason: `expected definition revision ${request.expectedDefinitionRevision}; current revision is ${current.definition.revision}`,
      });
    const definition: RuntimeDefinition = {
      ...current.definition,
      revision: current.definition.revision + 1,
      actions: current.definition.actions.map((action) => ({
        ...action,
        desired: request.desired,
      })),
    };
    try {
      const prepared = await plan(definition);
      const semantic = {
        catalogRevision: current.catalogRevision,
        definitionId: definition.id,
        fromDefinitionRevision: current.definition.revision,
        nextDefinitionRevision: definition.revision,
        desired: request.desired,
        planDigest: prepared.digest,
      };
      return RuntimeTransitionPreviewOutcomeSchema.parse({
        status: 'ok',
        preview: RuntimeTransitionPreviewSchema.parse({
          schema: 'runtime-transition-preview/v1',
          catalogRevision: semantic.catalogRevision,
          definitionId: semantic.definitionId,
          fromDefinitionRevision: semantic.fromDefinitionRevision,
          nextDefinitionRevision: semantic.nextDefinitionRevision,
          desired: semantic.desired,
          digest: canonicalDigest(semantic),
          plan: prepared,
        }),
      });
    } catch (error) {
      return RuntimeTransitionPreviewOutcomeSchema.parse({
        status: 'invalid',
        reason: error instanceof RuntimePlanError ? error.message : String(error),
      });
    }
  }
  async function previewRestart(request: {
    definitionId: string;
    expectedCatalogRevision: number;
    expectedDefinitionRevision: number;
  }) {
    const current = await input.catalog.describe(request.definitionId);
    if (!current.definition)
      return RuntimeRestartPreviewOutcomeSchema.parse({
        status: 'not-found',
        reason: 'runtime definition does not exist',
      });
    if (current.catalogRevision !== request.expectedCatalogRevision)
      return RuntimeRestartPreviewOutcomeSchema.parse({
        status: 'stale-catalog',
        reason: `expected catalog revision ${request.expectedCatalogRevision}; current revision is ${current.catalogRevision}`,
      });
    if (current.definition.revision !== request.expectedDefinitionRevision)
      return RuntimeRestartPreviewOutcomeSchema.parse({
        status: 'stale-definition',
        reason: `expected definition revision ${request.expectedDefinitionRevision}; current revision is ${current.definition.revision}`,
      });
    const definition: RuntimeDefinition = {
      ...current.definition,
      revision: current.definition.revision + 1,
    };
    try {
      const prepared = await plan(definition, 'restart');
      return RuntimeRestartPreviewOutcomeSchema.parse({
        status: 'ok',
        preview: createRuntimeRestartPreview({
          catalogRevision: current.catalogRevision,
          definitionId: definition.id,
          fromDefinitionRevision: current.definition.revision,
          plan: prepared,
        }),
      });
    } catch (error) {
      return RuntimeRestartPreviewOutcomeSchema.parse({
        status: 'invalid',
        reason: error instanceof RuntimePlanError ? error.message : String(error),
      });
    }
  }
  return { previewTransition, previewRestart };
}

export type RuntimePreviews = ReturnType<typeof createRuntimePreviews>;
