import { AppError } from 'stitchkit/contract';
import type { HostAppsSnapshot } from '../host-apps/contract.ts';
import type { createHostAppsOperator } from '../host-apps/operator.ts';
import type { HostAppsReadOptions } from '../host-apps/read-options.ts';
import { NodeReadDeliveryFailureError } from '../node/read/read-only-client.ts';
import {
  callResidentNodeRead,
  residentNodeReadRequest,
} from '../node/resident/node-read-client.ts';
import type { ResidentNodeReadResponse } from '../node/resident/node-read-contract.ts';
import type { ResidentNodeReadRequest } from '../node/resident/node-read-request.ts';
import {
  RESIDENT_SOCKET_READ_TIMEOUT_MS,
  ResidentNodeReadUnavailableError,
} from '../node/resident/socket-frame.ts';
import { loadAdjustedTimeoutMs } from '../node/update/load-budget.ts';

export type AppsResidentCall = (
  request: ResidentNodeReadRequest,
  options?: HostAppsReadOptions,
) => Promise<ResidentNodeReadResponse>;

function canUseLocalFallback(error: unknown, options: HostAppsReadOptions): boolean {
  return (
    !options.signal?.aborted &&
    error instanceof ResidentNodeReadUnavailableError &&
    (error.code === 'source-absent' || error.code === 'source-unavailable')
  );
}

/**
 * A resident that did not deliver is named as such: a resident started seconds ago on a slow
 * node answers a snapshot after the read deadline, and a caller that verifies a fresh
 * generation repeats the read only when the error says the resident timed out. A cancelled
 * read is the caller's own abort and reaches it unchanged.
 */
function residentReadFailure(error: unknown): unknown {
  if (!(error instanceof NodeReadDeliveryFailureError) || error.code === 'cancelled')
    return error;
  return new AppError('RESIDENT_READ_UNAVAILABLE', {
    message: `The resident node reader did not deliver: ${error.code}.`,
    status: 503,
    retryable: error.code === 'timeout',
    details: { reason: error.code },
    cause: error,
  });
}

export function withResidentReadAuthority(
  operator: ReturnType<typeof createHostAppsOperator>,
  call: AppsResidentCall = callResidentNodeRead,
) {
  return {
    ...operator,
    async snapshot(options: HostAppsReadOptions = {}): Promise<HostAppsSnapshot> {
      try {
        const response = await call(
          residentNodeReadRequest({ operation: 'host-apps-snapshot' }),
          {
            ...options,
            timeoutMs:
              options.timeoutMs ?? loadAdjustedTimeoutMs(RESIDENT_SOCKET_READ_TIMEOUT_MS),
          },
        );
        if (response.status === 'unavailable' && response.reason === 'response-oversized')
          throw new AppError('RESIDENT_READ_UNAVAILABLE', {
            message: 'The resident node reader could not deliver the full snapshot.',
            status: 503,
            details: { reason: response.reason },
          });
        if (
          response.status !== 'ok' ||
          response.operation !== 'host-apps-snapshot' ||
          response.result.schema !== 'host-apps-snapshot/v4'
        )
          throw new Error('resident-node-read-snapshot-unavailable');
        return response.result;
      } catch (error) {
        if (!canUseLocalFallback(error, options)) throw residentReadFailure(error);
        return operator.snapshot(options);
      }
    },
    async failureEventSlice(
      target: string,
      limit = 100,
      cursor?: string,
      options: HostAppsReadOptions = {},
    ) {
      try {
        const response = await call(
          residentNodeReadRequest({
            operation: 'host-app-failure-read',
            target,
            after: cursor ?? null,
            limit,
          }),
          options,
        );
        if (response.status !== 'ok' || response.operation !== 'host-app-failure-read')
          throw new Error('resident-node-read-failure-evidence-unavailable');
        return response.result;
      } catch (error) {
        if (!canUseLocalFallback(error, options)) throw residentReadFailure(error);
        return operator.failureEventSlice(target, limit, cursor, options);
      }
    },
  };
}
export type AppsOperator = ReturnType<typeof withResidentReadAuthority>;
