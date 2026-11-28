import type { RuntimeCatalogOwner } from '../target/catalog.ts';
import type { RuntimeOperationOwner } from './operation.ts';

/** Finish a crash-interrupted intent commit before any accepted transition effect can run. */
export async function recoverRuntimeTransitions(input: {
  catalog: RuntimeCatalogOwner;
  operations: RuntimeOperationOwner;
}): Promise<void> {
  for (const operation of await input.operations.listUnsettled()) {
    const transition = operation.catalogTransition;
    if (
      operation.status === 'accepted' &&
      transition &&
      operation.definition &&
      operation.plan
    ) {
      const current = await input.catalog.describe(operation.definitionId);
      const alreadyCommitted =
        current.catalogRevision === transition.expectedCatalogRevision + 1 &&
        current.definition?.revision === operation.definition.revision;
      const canCommit =
        current.catalogRevision === transition.expectedCatalogRevision &&
        current.definition?.revision === transition.fromDefinitionRevision;
      const committed =
        alreadyCommitted ||
        (canCommit &&
          (
            await input.catalog.update(
              transition.expectedCatalogRevision,
              operation.definition,
            )
          ).status === 'ok');
      if (committed) await input.operations.resumeAccepted(operation.operationId);
      else
        await input.operations.abandonAccepted(
          operation.operationId,
          'catalog transition could not be recovered before runtime effects',
        );
      continue;
    }
    await input.operations.recover(operation.operationId);
  }
}
