import { createContractFactory } from 'stitchkit/contract';
import {
  ConsumerUpdateAdmissionRequestSchema,
  ConsumerUpdateAdmissionResponseSchema,
} from '../../../src/consumer-update/owner-contract.ts';
import {
  CONSUMER_UPDATE_AUTHORITY_INGRESS_PATH,
  CONSUMER_UPDATE_AUTHORITY_MAX_REQUEST_BYTES,
  CONSUMER_UPDATE_AUTHORITY_TIMEOUT_MS,
} from './authority-policy.ts';

const { defineContract } = createContractFactory<'consumer-update-issue'>().configure({
  toolExposure: { default: ['HTTP'] },
});

export const consumerUpdateAuthorityContract = defineContract(
  { prefix: CONSUMER_UPDATE_AUTHORITY_INGRESS_PATH, scope: 'consumer-update-issue' },
  {
    issue: {
      method: 'POST',
      effect: 'write',
      path: '/issue',
      desc: 'Issue a short-lived admission for an independently observed consumer updater',
      input: ConsumerUpdateAdmissionRequestSchema,
      output: ConsumerUpdateAdmissionResponseSchema,
      maxJsonBodyBytes: CONSUMER_UPDATE_AUTHORITY_MAX_REQUEST_BYTES,
      timeout: CONSUMER_UPDATE_AUTHORITY_TIMEOUT_MS,
    },
  },
);
