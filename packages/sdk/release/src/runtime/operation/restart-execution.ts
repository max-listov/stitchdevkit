import type { z } from 'zod';
import type { RuntimeDefinition } from '../../contract/runtime-owner.ts';
import {
  RuntimeAcceptedSchema,
  type RuntimeRestartPreview,
  type RuntimeRestartPreviewOutcomeSchema,
} from '../owner/owner-outcomes.ts';
import type { RuntimeCatalogOwner } from '../target/catalog.ts';
import type { RuntimeOperationOwner } from './operation.ts';

type RestartRequest = {
  requestId: string;
  definitionId: string;
  expectedCatalogRevision: number;
  expectedDefinitionRevision: number;
  expectedPreviewDigest: string;
};

export async function executeRuntimeRestart(input: {
  request: RestartRequest;
  catalog: RuntimeCatalogOwner;
  operations: RuntimeOperationOwner;
  mutate: <T>(effect: () => Promise<T>) => Promise<T>;
  preview: (
    request: Omit<RestartRequest, 'requestId' | 'expectedPreviewDigest'>,
  ) => Promise<z.infer<typeof RuntimeRestartPreviewOutcomeSchema>>;
}) {
  return input.mutate(async () => {
    const request = input.request;
    const prior = await input.operations.lookupRequest(request.requestId);
    if (prior)
      return RuntimeAcceptedSchema.parse(
        prior.requestDigest === request.expectedPreviewDigest
          ? { status: 'accepted', operation: prior }
          : { status: 'idempotency-conflict', operation: prior },
      );
    const outcome = await input.preview(request);
    if (outcome.status !== 'ok')
      return RuntimeAcceptedSchema.parse({
        status: outcome.status === 'not-found' ? 'not-found' : 'stale-definition',
        reason: outcome.reason,
      });
    const preview: RuntimeRestartPreview = outcome.preview;
    if (preview.digest !== request.expectedPreviewDigest)
      return RuntimeAcceptedSchema.parse({
        status: 'stale-definition',
        reason: 'the supplied restart preview digest is not current',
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
        'catalog restart could not be committed after durable acceptance',
      );
      return RuntimeAcceptedSchema.parse({
        status: 'stale-definition',
        reason: 'catalog changed while accepting the restart',
      });
    }
    await input.operations.resumeAccepted(accepted.operation.operationId);
    return RuntimeAcceptedSchema.parse(accepted);
  });
}
