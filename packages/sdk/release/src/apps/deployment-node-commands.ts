import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { DeploymentEnvKeysReadSchema } from '../cli/env-contract.ts';
import { readEnvFileKeys } from '../cli/env-file.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import {
  DEPLOYMENT_TRAFFIC_READ_V1,
  DEPLOYMENT_TRAFFIC_READ_V2,
  DeploymentTrafficReadSchema,
  readThisNodeDeploymentTraffic,
} from '../deployment/deployment-traffic.ts';
import { readThisNodeDeploymentFacts } from '../deployment/node-facts.ts';
import { refusedByNode } from './node-refusal.ts';

/**
 * Deployment traffic, evidence, and environment-key commands queried over SSH (`transports/node-ask.ts`).
 */
export function appsDeploymentNodeCommands() {
  return [
    defineCliCommand({
      name: 'deployment-traffic',
      description:
        "Answer this node's traffic switch and which of a deployment's routes nginx sends through it.",
      input: ReleaseObservationIdentitySchema.omit({ schemaVersion: true }).extend({
        trafficSchema: z
          .enum([DEPLOYMENT_TRAFFIC_READ_V1, DEPLOYMENT_TRAFFIC_READ_V2])
          .default(DEPLOYMENT_TRAFFIC_READ_V1),
      }),
      output: DeploymentTrafficReadSchema,
      handler: async ({ input }) => {
        const { trafficSchema, ...declared } = input;
        const identity = ReleaseObservationIdentitySchema.parse({
          schemaVersion: 1,
          ...declared,
        });
        try {
          return await readThisNodeDeploymentTraffic({ identity, schema: trafficSchema });
        } catch (error) {
          throw refusedByNode(error);
        }
      },
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
    defineCliCommand({
      name: 'deployment-env-keys',
      description:
        'Answer ONLY the sorted key names present in this node deployment environment file; secret values are never read outward.',
      input: ReleaseObservationIdentitySchema.omit({ schemaVersion: true }).extend({
        environmentLink: z.string().min(1).default('.env'),
      }),
      output: DeploymentEnvKeysReadSchema,
      handler: async ({ input }) => {
        const { environmentLink, ...declared } = input;
        const identity = ReleaseObservationIdentitySchema.parse({
          schemaVersion: 1,
          ...declared,
        });
        try {
          const facts = await readThisNodeDeploymentFacts({ identity, environmentLink });
          const { present, keys } = await readEnvFileKeys(facts.facts.environmentFile);
          return DeploymentEnvKeysReadSchema.parse({
            schema: 'deployment-env-keys-read/v1',
            identity,
            present,
            keys,
          });
        } catch (error) {
          throw refusedByNode(error);
        }
      },
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
  ];
}
