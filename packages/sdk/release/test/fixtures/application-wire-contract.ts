import { serviceDescriptorFromContract } from '@stitchwire/client';
import { createContractFactory } from 'stitchkit';
import { z } from 'zod';

const Input = z.object({});
export const ApplicationWireResultSchema = z.object({
  revision: z.string(),
  caller: z.string(),
  writes: z.number(),
});
const { defineContract } = createContractFactory<'fixture'>().configure({
  toolExposure: { default: ['HTTP'] },
});
export const applicationWireContract = defineContract(
  { prefix: '/fixture', scope: 'fixture' },
  {
    status: {
      method: 'POST',
      effect: 'read',
      path: '/status',
      desc: 'Synthetic acceptance read',
      input: Input,
      output: ApplicationWireResultSchema,
      maxJsonBodyBytes: 1024,
      timeout: 1000,
    },
    mutate: {
      method: 'POST',
      effect: 'write',
      path: '/mutate',
      desc: 'Synthetic acceptance write',
      input: Input,
      output: ApplicationWireResultSchema,
      maxJsonBodyBytes: 1024,
      timeout: 1000,
    },
  },
);
export function applicationWireDescriptor(revision: string) {
  return serviceDescriptorFromContract(applicationWireContract, {
    service: 'fixture.api',
    revision,
    maxInflight: 1,
    responseBytes: { status: 1024, mutate: 1024 },
  });
}
