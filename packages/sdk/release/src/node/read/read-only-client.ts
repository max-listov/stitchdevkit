import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { HOST_APPS_PRESENTATION_ASSET_READ } from '../../host-apps/presentation-contract.ts';
import {
  NODE_OBSERVATION_MAX_RESPONSE_BYTES,
  NODE_OBSERVATION_TIMEOUT_MS,
} from '../observation/policy.ts';
import {
  type ResidentNodeReadRequest,
  ResidentNodeReadRequestSchema,
} from '../resident/node-read-request.ts';
import { expandHostAppsSnapshot } from '../resident/node-read-snapshot-encoding.ts';
import {
  type CompatibleResidentNodeRead,
  type CompatibleResidentNodeReadFailure,
  readCompatibleResidentNodeResponse,
} from './read-only-contract.ts';

export type NodeReadDelivery = {
  (request: ResidentNodeReadRequest, input: { signal: AbortSignal }): Promise<unknown>;
  readonly maxResponseBytes?: number;
};

const NodeReadDeliveryFailureCodeSchema = z.enum([
  'timeout',
  'cancelled',
  'source-absent',
  'source-unavailable',
  'response-oversized',
  'response-trailing-frame',
  'response-invalid-json',
  'delivery-failed',
]);
export type NodeReadDeliveryFailureCode = z.infer<
  typeof NodeReadDeliveryFailureCodeSchema
>;

const NodeReadDeliveryCategorySchema = z.enum(['transport', 'framing', 'limit']);

/**
 * What a delivery failure says about itself, read from the error's own fields. A pure
 * reader runs in a consumer profile next to whatever generation of this package built the
 * delivery, so the class of the error it catches can be another copy of
 * `NodeReadDeliveryFailureError`: `instanceof` would miss it, and the message is prose. The
 * `category` and `code` fields are the contract.
 */
const NodeReadDeliveryFailureShape = z.object({
  category: NodeReadDeliveryCategorySchema,
  code: NodeReadDeliveryFailureCodeSchema,
});

export class NodeReadDeliveryFailureError extends Error {
  readonly category: 'transport' | 'framing' | 'limit';
  readonly code: NodeReadDeliveryFailureCode;

  constructor(input: {
    category: 'transport' | 'framing' | 'limit';
    code: NodeReadDeliveryFailureCode;
    message: string;
  }) {
    super(input.message);
    this.name = 'NodeReadDeliveryFailureError';
    this.category = input.category;
    this.code = input.code;
  }
}

export type NodeReadOnlyClient = {
  call: (
    request: ResidentNodeReadRequest,
    input?: { signal?: AbortSignal },
  ) => Promise<CompatibleResidentNodeRead>;
};

function malformed(
  detail: string,
  failure: Omit<CompatibleResidentNodeReadFailure, 'schema'>,
): CompatibleResidentNodeRead {
  return {
    status: 'malformed',
    detail,
    failure: { schema: 'resident-node-read-failure/v1', ...failure },
  };
}

function boundedCauseName(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  const value = error.name.replaceAll(/[^a-zA-Z0-9_-]/g, '').slice(0, 80);
  return value || undefined;
}

function deliveryFailure(
  error: unknown,
  input: { callerCancelled: boolean; deadlineExpired: boolean },
): CompatibleResidentNodeRead {
  if (input.callerCancelled) {
    return malformed('delivery-unavailable', {
      category: 'transport',
      code: 'cancelled',
    });
  }
  if (input.deadlineExpired) {
    return malformed('delivery-unavailable', {
      category: 'transport',
      code: 'timeout',
    });
  }
  const named =
    error instanceof Error ? NodeReadDeliveryFailureShape.safeParse(error) : null;
  if (named?.success) {
    return malformed('delivery-unavailable', {
      category: named.data.category,
      code: named.data.code,
      causeName: boundedCauseName(error),
    });
  }
  if (error instanceof SyntaxError) {
    return malformed('delivery-unavailable', {
      category: 'framing',
      code: 'response-invalid-json',
      causeName: boundedCauseName(error),
    });
  }
  return malformed('delivery-failed', {
    category: 'transport',
    code: 'delivery-failed',
    causeName: boundedCauseName(error),
  });
}

function oversizedResponse(): CompatibleResidentNodeRead {
  return malformed('response-oversized', {
    category: 'limit',
    code: 'response-oversized',
  });
}

async function readNodeResponse(
  raw: unknown,
  request: ResidentNodeReadRequest,
  maxResponseBytes: number,
  signal: AbortSignal,
): Promise<CompatibleResidentNodeRead> {
  signal.throwIfAborted();
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(raw);
  } catch (error) {
    return malformed('response-contract-invalid', {
      category: 'contract',
      code: 'response-not-json',
      causeName: boundedCauseName(error),
    });
  }
  if (encoded === undefined || Buffer.byteLength(encoded) > maxResponseBytes)
    return oversizedResponse();

  let expanded: unknown;
  try {
    expanded = await expandHostAppsSnapshot(raw, request, signal);
  } catch (error) {
    signal.throwIfAborted();
    if (
      error instanceof Error &&
      'code' in error &&
      error.code === 'ERR_BUFFER_TOO_LARGE'
    )
      return oversizedResponse();
    return malformed('response-contract-invalid', {
      category: 'contract',
      code: 'response-contract-invalid',
      causeName: boundedCauseName(error),
    });
  }
  return readCompatibleResidentNodeResponse(expanded);
}

export function createNodeReadOnlyClient(input: {
  delivery: NodeReadDelivery;
  timeoutMs?: number;
  maxResponseBytes?: number;
}): NodeReadOnlyClient {
  const timeoutMs = input.timeoutMs ?? NODE_OBSERVATION_TIMEOUT_MS;
  const deliveryMaxResponseBytes =
    input.delivery.maxResponseBytes ?? NODE_OBSERVATION_MAX_RESPONSE_BYTES;
  const maxResponseBytes = input.maxResponseBytes ?? deliveryMaxResponseBytes;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2_147_483_647) {
    throw new Error('node-read-client-timeout-invalid');
  }
  if (
    !Number.isSafeInteger(maxResponseBytes) ||
    maxResponseBytes <= 0 ||
    !Number.isSafeInteger(deliveryMaxResponseBytes) ||
    deliveryMaxResponseBytes <= 0
  )
    throw new Error('node-read-client-response-limit-invalid');
  if (maxResponseBytes > deliveryMaxResponseBytes) {
    throw new Error('node-read-client-response-limit-exceeds-delivery');
  }
  return {
    call: async (rawRequest, options = {}) => {
      const request = ResidentNodeReadRequestSchema.parse(rawRequest);
      if (options.signal?.aborted) {
        return deliveryFailure(options.signal.reason, {
          callerCancelled: true,
          deadlineExpired: false,
        });
      }
      const controller = new AbortController();
      const startedAt = performance.now();
      let deadlineExpired = false;
      const expire = () => {
        deadlineExpired = true;
        controller.abort(
          new NodeReadDeliveryFailureError({
            category: 'transport',
            code: 'timeout',
            message: 'node read deadline expired',
          }),
        );
      };
      const cancel = () => controller.abort(options.signal?.reason);
      options.signal?.addEventListener('abort', cancel, { once: true });
      const timer = setTimeout(expire, timeoutMs);
      let response: CompatibleResidentNodeRead;
      let stopWaiting: (() => void) | undefined;
      try {
        response = await new Promise<CompatibleResidentNodeRead>((resolve, reject) => {
          const aborted = () => reject(controller.signal.reason);
          stopWaiting = () => controller.signal.removeEventListener('abort', aborted);
          controller.signal.addEventListener('abort', aborted, { once: true });
          void Promise.resolve()
            .then(() => {
              controller.signal.throwIfAborted();
              return input.delivery(ResidentNodeReadRequestSchema.parse(request), {
                signal: controller.signal,
              });
            })
            .then((raw) =>
              readNodeResponse(raw, request, maxResponseBytes, controller.signal),
            )
            .then(resolve, reject);
        });
        if (performance.now() - startedAt >= timeoutMs) expire();
        controller.signal.throwIfAborted();
      } catch (error) {
        return deliveryFailure(error, {
          callerCancelled: options.signal?.aborted ?? false,
          deadlineExpired,
        });
      } finally {
        clearTimeout(timer);
        stopWaiting?.();
        options.signal?.removeEventListener('abort', cancel);
      }
      const responseRequestId =
        response.status === 'supported'
          ? response.response.requestId
          : 'requestId' in response
            ? response.requestId
            : undefined;
      if (responseRequestId && responseRequestId !== request.requestId) {
        return malformed('response-id-mismatch', {
          category: 'correlation',
          code: 'response-id-mismatch',
        });
      }
      if (
        response.status === 'supported' &&
        response.response.status === 'ok' &&
        response.response.operation !== request.operation
      ) {
        return malformed('response-operation-mismatch', {
          category: 'correlation',
          code: 'response-operation-mismatch',
        });
      }
      if (
        request.operation === HOST_APPS_PRESENTATION_ASSET_READ &&
        response.status === 'supported' &&
        response.response.status === 'ok' &&
        response.response.operation === HOST_APPS_PRESENTATION_ASSET_READ &&
        response.response.result.sha256 !== request.sha256
      ) {
        return malformed('response-selector-mismatch', {
          category: 'correlation',
          code: 'response-selector-mismatch',
          path: 'result.sha256',
        });
      }
      if (
        (response.status === 'unsupported-domain-version' ||
          response.status === 'unknown-domain-value') &&
        response.operation !== request.operation
      ) {
        return malformed('response-operation-mismatch', {
          category: 'correlation',
          code: 'response-operation-mismatch',
        });
      }
      return response;
    },
  };
}

type WireRequestInput = z.input<typeof ResidentNodeReadRequestSchema>;
type PublicReadOperation = Exclude<
  WireRequestInput['operation'],
  'catalog-reader-capability'
>;
type NodeReadInput<Operation extends PublicReadOperation = PublicReadOperation> =
  Operation extends PublicReadOperation
    ? Omit<Extract<WireRequestInput, { operation: Operation }>, 'schema' | 'requestId'>
    : never;

/** Build and validate a public request with a new correlation id. */
export function nodeReadRequest<Operation extends PublicReadOperation>(
  operation: NodeReadInput & { operation: Operation },
): Extract<ResidentNodeReadRequest, { operation: Operation }>;
export function nodeReadRequest(operation: NodeReadInput): ResidentNodeReadRequest {
  return ResidentNodeReadRequestSchema.parse({
    schema: 'resident-node-read-request/v1',
    requestId: randomUUID(),
    ...operation,
  });
}
