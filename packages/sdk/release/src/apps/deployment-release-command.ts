import { defineCliCommand } from 'stitchkit/cli';
import {
  ReleaseInvocationIdSchema,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { readDeploymentRelease } from '../deployment/deployment-release-read.ts';
import { readThisNodeDeploymentRoot } from '../deployment/node-facts.ts';
import { DeploymentReleaseReadSchema } from '../release-history/copy.ts';
import { refusedByNode } from './node-refusal.ts';

/** `apps deployment-release`: what the machine that launched a release asks of the main record of it. */
export function appsDeploymentReleaseCommand() {
  return [
    defineCliCommand({
      name: 'deployment-release',
      description:
        'Answer the record of one release of a deployment in the release history of this node, by its invocation.',
      input: ReleaseObservationIdentitySchema.omit({ schemaVersion: true }).extend({
        invocationId: ReleaseInvocationIdSchema,
      }),
      output: DeploymentReleaseReadSchema,
      handler: async ({ input }) => {
        const { invocationId, ...declared } = input;
        const identity = ReleaseObservationIdentitySchema.parse({
          schemaVersion: 1,
          ...declared,
        });
        try {
          const deploymentRoot = await readThisNodeDeploymentRoot({ identity });
          return DeploymentReleaseReadSchema.parse({
            schema: 'deployment-release-read/v1',
            identity,
            invocationId,
            ...(await readDeploymentRelease({ identity, invocationId, deploymentRoot })),
          });
        } catch (error) {
          throw refusedByNode(error);
        }
      },
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
  ];
}
