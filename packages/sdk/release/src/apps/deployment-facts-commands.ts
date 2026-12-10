import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import {
  DeploymentFactsReadSchema,
  readThisNodeDeploymentFacts,
  recordThisNodeDeploymentEnvironment,
} from '../deployment/node-facts.ts';
import { refusedByNode } from './node-refusal.ts';

/**
 * Node-local deployment facts and environment layout commands invoked on every release and
 * pre-deploy check over SSH. Kept in a lightweight module so `apps deployment-facts` runs
 * without loading host-apps runtime drivers, console views, or traffic-switch modules.
 */
export function appsDeploymentFactsCommands() {
  return [
    defineCliCommand({
      name: 'deployment-facts',
      description:
        'Answer what only this node knows of a deployment: its roots and its environment file.',
      input: ReleaseObservationIdentitySchema.omit({ schemaVersion: true }).extend({
        environmentLink: z.string().min(1).default('.env'),
      }),
      output: DeploymentFactsReadSchema,
      handler: async ({ input }) => {
        const { environmentLink, ...declared } = input;
        const identity = ReleaseObservationIdentitySchema.parse({
          schemaVersion: 1,
          ...declared,
        });
        try {
          return await readThisNodeDeploymentFacts({ identity, environmentLink });
        } catch (error) {
          throw refusedByNode(error);
        }
      },
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
    defineCliCommand({
      name: 'deployment-layout',
      description:
        'Record the environment file a running deployment uses where its layout names none, and answer its facts.',
      input: ReleaseObservationIdentitySchema.omit({ schemaVersion: true }).extend({
        environmentFile: z.string().min(1),
      }),
      output: DeploymentFactsReadSchema,
      handler: async ({ input }) => {
        const { environmentFile, ...declared } = input;
        const identity = ReleaseObservationIdentitySchema.parse({
          schemaVersion: 1,
          ...declared,
        });
        try {
          return await recordThisNodeDeploymentEnvironment({ identity, environmentFile });
        } catch (error) {
          throw refusedByNode(error);
        }
      },
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
  ];
}
