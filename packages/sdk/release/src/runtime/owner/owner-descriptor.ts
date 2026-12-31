import path from 'node:path';
import { serviceDescriptorFromContract } from '@stitchwire/client';
import { LOG_FOLLOW_MAX_STREAM_BYTES } from '../../log-follow/policy.ts';
import { runtimeOwnerContract } from './owner-contract.ts';
import {
  RUNTIME_OWNER_MAX_INFLIGHT,
  RUNTIME_OWNER_MAX_RESPONSE_BYTES,
  RUNTIME_OWNER_REVISION,
  RUNTIME_OWNER_SERVICE,
} from './owner-policy.ts';

export function runtimeOwnerDescriptorFileIn(serviceRoot: string): string {
  return path.join(path.resolve(serviceRoot), `${RUNTIME_OWNER_SERVICE}.descriptor.json`);
}

/**
 * Generated from the contract: each endpoint's effect is declared beside it in the contract, and
 * every endpoint gets the one response bound, so a new route needs no descriptor edit. A followed
 * log carries many pages in one answer, so its bound is its own.
 */
export const RUNTIME_OWNER_DESCRIPTOR = serviceDescriptorFromContract(
  runtimeOwnerContract,
  {
    service: RUNTIME_OWNER_SERVICE,
    revision: RUNTIME_OWNER_REVISION,
    maxInflight: RUNTIME_OWNER_MAX_INFLIGHT,
    responseBytes: {
      ...Object.fromEntries(
        Object.keys(runtimeOwnerContract.endpoints).map((id) => [
          id,
          RUNTIME_OWNER_MAX_RESPONSE_BYTES,
        ]),
      ),
      'target-logs-follow': LOG_FOLLOW_MAX_STREAM_BYTES,
    },
  },
);
