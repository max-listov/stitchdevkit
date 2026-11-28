import { createServiceOperationStream } from '../../node/service/service-operation-stream.ts';
import { runtimeOwnerContract } from '../owner/owner-contract.ts';
import { requireRuntimeOwnerDescriptorOperation } from '../owner/owner-refusal.ts';
import type { OwnerTransport } from './owner-wire-transport.ts';

/** Transitions, restarts, starts and the operation each of them becomes. */
export function ownerOperationCalls({ post, callWithOutput }: OwnerTransport) {
  return {
    previewTransition: (
      definitionId: string,
      expectedCatalogRevision: number,
      expectedDefinitionRevision: number,
      desired: 'running' | 'stopped',
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'transition-preview',
        {
          requestId,
          definitionId,
          expectedCatalogRevision,
          expectedDefinitionRevision,
          desired,
        },
        runtimeOwnerContract.endpoints['transition-preview'].output,
      ),
    executeTransition: (
      definitionId: string,
      expectedCatalogRevision: number,
      expectedDefinitionRevision: number,
      desired: 'running' | 'stopped',
      expectedPreviewDigest: string,
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'transition-execute',
        {
          requestId,
          definitionId,
          expectedCatalogRevision,
          expectedDefinitionRevision,
          desired,
          expectedPreviewDigest,
        },
        runtimeOwnerContract.endpoints['transition-execute'].output,
      ),
    previewRestart: (
      definitionId: string,
      expectedCatalogRevision: number,
      expectedDefinitionRevision: number,
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'restart-preview',
        {
          requestId,
          definitionId,
          expectedCatalogRevision,
          expectedDefinitionRevision,
        },
        runtimeOwnerContract.endpoints['restart-preview'].output,
      ),
    executeRestart: (
      definitionId: string,
      expectedCatalogRevision: number,
      expectedDefinitionRevision: number,
      expectedPreviewDigest: string,
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'restart-execute',
        {
          requestId,
          definitionId,
          expectedCatalogRevision,
          expectedDefinitionRevision,
          expectedPreviewDigest,
        },
        runtimeOwnerContract.endpoints['restart-execute'].output,
      ),
    start: (
      definitionId: string,
      expectedDefinitionRevision: number,
      expectedPlanDigest: string,
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'start',
        {
          requestId,
          definitionId,
          expectedDefinitionRevision,
          expectedPlanDigest,
        },
        runtimeOwnerContract.endpoints.start.output,
      ),
    operation: (operationId: string, requestId = crypto.randomUUID()) =>
      callWithOutput(
        'operation',
        { requestId, operationId },
        runtimeOwnerContract.endpoints.operation.output,
      ),
    open: (
      operationId: string,
      runId: string,
      actionId: string,
      endpointId: string,
      viewer: 'browser' | 'copy' = 'browser',
      requestId = crypto.randomUUID(),
    ) =>
      callWithOutput(
        'open',
        { requestId, operationId, runId, actionId, endpointId, viewer },
        runtimeOwnerContract.endpoints.open.output,
      ),
    cancel: (operationId: string, requestId = crypto.randomUUID()) =>
      callWithOutput(
        'cancel',
        { requestId, operationId },
        runtimeOwnerContract.endpoints.cancel.output,
      ),
    observe: (
      operationId: string,
      options: {
        afterSequence?: number;
        requestId?: string;
        signal?: AbortSignal;
      } = {},
    ) => {
      const declared = requireRuntimeOwnerDescriptorOperation('observe');
      const payload = runtimeOwnerContract.endpoints.observe.input.parse({
        requestId: options.requestId ?? crypto.randomUUID(),
        operationId,
        ...(options.afterSequence === undefined
          ? {}
          : { afterSequence: options.afterSequence }),
      });
      return createServiceOperationStream({
        open: (signal) => post(declared.path, payload, signal),
        item: runtimeOwnerContract.endpoints.observe.stream.item,
        maxFrameBytes: declared.limits.responseBytes,
        ...(options.signal ? { signal: options.signal } : {}),
        name: 'runtime-owner-observation',
      });
    },
  };
}
