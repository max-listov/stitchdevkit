import type { RuntimeResource } from '../../contract/runtime-owner.ts';
import type { RuntimeOperationOwner } from '../operation/operation.ts';
import { RuntimeOpenChoiceOutcomeSchema } from './owner-outcomes.ts';

/** Resolves an endpoint of an immutable run to the way a viewer opens it, or says why it cannot. */
export async function openRuntimeEndpoint(
  input: {
    operations: RuntimeOperationOwner;
    open?: (input: {
      operationId: string;
      runId: string;
      resource: RuntimeResource;
      endpoint: RuntimeResource['endpoints'][number];
      viewer: 'browser' | 'copy';
    }) => Promise<unknown>;
  },
  request: {
    operationId: string;
    runId: string;
    actionId: string;
    endpointId: string;
    viewer: 'browser' | 'copy';
  },
) {
  const operation = await input.operations.lookup(request.operationId);
  if (!operation)
    return RuntimeOpenChoiceOutcomeSchema.parse({
      status: 'not-found',
      reason: 'runtime operation does not exist',
    });
  if (operation.run.runId !== request.runId)
    return RuntimeOpenChoiceOutcomeSchema.parse({
      status: 'stale-binding',
      reason: 'run identity does not match the durable operation',
    });
  const resource = operation.run.resources.find(
    (entry) => entry.actionId === request.actionId,
  );
  const endpoint = resource?.endpoints.find((entry) => entry.id === request.endpointId);
  if (!resource || !endpoint)
    return RuntimeOpenChoiceOutcomeSchema.parse({
      status: 'not-found',
      reason: 'named endpoint does not exist in the immutable run',
    });
  const phase = operation.phases.find((entry) => entry.actionId === request.actionId);
  if (!phase || !['ready', 'reused'].includes(phase.phase) || !phase.identity)
    return RuntimeOpenChoiceOutcomeSchema.parse({
      status: 'stale-binding',
      reason: 'the immutable run has no observed live identity for this endpoint',
    });
  if (!input.open)
    return RuntimeOpenChoiceOutcomeSchema.parse({
      status: 'host-unavailable',
      reason: 'runtime endpoint resolver is not configured on this node',
    });
  return RuntimeOpenChoiceOutcomeSchema.parse(
    await input.open({
      operationId: request.operationId,
      runId: request.runId,
      resource,
      endpoint,
      viewer: request.viewer,
    }),
  );
}
