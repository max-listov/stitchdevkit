import type { RuntimeDefinition, RuntimeProposal } from '../../contract/runtime-owner.ts';
import {
  RuntimeOwnerCapabilityReadSchema,
  unknownRuntimeOwnerCapabilityKeys,
} from '../owner/owner-capability.ts';
import { runtimeOwnerContract } from '../owner/owner-contract.ts';
import type { OwnerTransport } from './owner-wire-transport.ts';

/** What the node offers, what it declares and what it merely sees. */
export function ownerCatalogCalls({ target, request, callWithOutput }: OwnerTransport) {
  return {
    /*
     * Read with the tolerant schema: a node one wave ahead must cost this client
     * the field it added and nothing else. Parsed strictly, one additive key took
     * whole nodes off a consumer's panel while those nodes answered every request.
     * The dropped keys are named once per answer, because a capability that
     * vanishes silently sends the operator looking for a broken node.
     */
    capabilities: async (requestId = crypto.randomUUID()) => {
      const response = await request('capabilities', { requestId });
      const answer: unknown = await response.json();
      const unknown = unknownRuntimeOwnerCapabilityKeys(answer);
      if (unknown.length > 0) {
        console.warn(
          `! runtime owner ${target} declares ${unknown.length} capability field(s) this client does not know (${unknown.join(', ')}); they are ignored, and this client is older than that node`,
        );
      }
      return RuntimeOwnerCapabilityReadSchema.parse(answer);
    },
    list: (requestId = crypto.randomUUID()) =>
      callWithOutput('list', { requestId }, runtimeOwnerContract.endpoints.list.output),
    /* The one listing that does not go through something declared first. */
    observedTargets: (requestId = crypto.randomUUID()) =>
      callWithOutput(
        'observed-targets',
        { requestId },
        runtimeOwnerContract.endpoints['observed-targets'].output,
      ),
    search: (query: string, requestId = crypto.randomUUID()) =>
      callWithOutput(
        'search',
        { requestId, query },
        runtimeOwnerContract.endpoints.search.output,
      ),
    describe: (definitionId: string, requestId = crypto.randomUUID()) =>
      callWithOutput(
        'describe',
        { requestId, definitionId },
        runtimeOwnerContract.endpoints.describe.output,
      ),
    register: (
      expectedCatalogRevision: number,
      definition: RuntimeDefinition,
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'register',
        { requestId, expectedCatalogRevision, definition },
        runtimeOwnerContract.endpoints.register.output,
      ),
    update: (
      expectedCatalogRevision: number,
      definition: RuntimeDefinition,
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'update',
        { requestId, expectedCatalogRevision, definition },
        runtimeOwnerContract.endpoints.update.output,
      ),
    remove: (
      expectedCatalogRevision: number,
      definitionId: string,
      expectedDefinitionRevision: number,
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'remove',
        {
          requestId,
          expectedCatalogRevision,
          definitionId,
          expectedDefinitionRevision,
        },
        runtimeOwnerContract.endpoints.remove.output,
      ),
    propose: (
      proposal: Omit<RuntimeProposal, 'id' | 'status'>,
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'propose',
        { requestId, proposal },
        runtimeOwnerContract.endpoints.propose.output,
      ),
    externalCloseReview: (
      targetId: string,
      observationId: string,
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'external-close-review',
        { requestId, targetId, observationId },
        runtimeOwnerContract.endpoints['external-close-review'].output,
      ),
    externalClose: (intentId: string, requestId = crypto.randomUUID()) =>
      callWithOutput(
        'external-close',
        { requestId, intentId },
        runtimeOwnerContract.endpoints['external-close'].output,
      ),
    externalForceClose: (intentId: string, requestId = crypto.randomUUID()) =>
      callWithOutput(
        'external-force-close',
        { requestId, intentId },
        runtimeOwnerContract.endpoints['external-force-close'].output,
      ),
    plan: (
      definitionId: string,
      expectedDefinitionRevision: number,
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'plan',
        { requestId, definitionId, expectedDefinitionRevision },
        runtimeOwnerContract.endpoints.plan.output,
      ),
  };
}
