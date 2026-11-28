import path from 'node:path';
import { serviceDescriptorFromContract } from '@stitchwire/client';
import { consumerUpdateAuthorityContract } from './authority-contract.ts';
import {
  CONSUMER_UPDATE_AUTHORITY_MAX_INFLIGHT,
  CONSUMER_UPDATE_AUTHORITY_MAX_RESPONSE_BYTES,
  CONSUMER_UPDATE_AUTHORITY_REVISION,
  CONSUMER_UPDATE_AUTHORITY_SERVICE,
} from './authority-policy.ts';

export const CONSUMER_UPDATE_AUTHORITY_DESCRIPTOR = serviceDescriptorFromContract(
  consumerUpdateAuthorityContract,
  {
    service: CONSUMER_UPDATE_AUTHORITY_SERVICE,
    revision: CONSUMER_UPDATE_AUTHORITY_REVISION,
    maxInflight: CONSUMER_UPDATE_AUTHORITY_MAX_INFLIGHT,
    responseBytes: { issue: CONSUMER_UPDATE_AUTHORITY_MAX_RESPONSE_BYTES },
  },
);

export function consumerUpdateAuthorityDescriptorFileIn(serviceRoot: string): string {
  return path.join(serviceRoot, `${CONSUMER_UPDATE_AUTHORITY_SERVICE}.descriptor.json`);
}

export function consumerUpdateAuthorityDeclarationFileIn(serviceRoot: string): string {
  return path.join(serviceRoot, `${CONSUMER_UPDATE_AUTHORITY_SERVICE}.json`);
}
