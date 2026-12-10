import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import {
  DeploymentReleasesReadSchema,
  readLocalDeploymentReleases,
} from '../cli/releases.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import {
  DeploymentAttemptsReadSchema,
  readDeploymentAttemptRecords,
} from '../deployment/deployment-attempts.ts';
import { readDeploymentSuperseded } from '../deployment/deployment-node-reads.ts';
import {
  readThisNodeDeploymentRegistry,
  readThisNodeDeploymentRoot,
} from '../deployment/node-facts.ts';
import { DeploymentSupersededReadSchema } from '../product/product-superseded-projection.ts';
import { refusedByNode } from './node-refusal.ts';

const IdentityInput = ReleaseObservationIdentitySchema.omit({ schemaVersion: true });

function identityOf(declared: z.infer<typeof IdentityInput>): ReleaseObservationIdentity {
  return ReleaseObservationIdentitySchema.parse({ schemaVersion: 1, ...declared });
}

/**
 * What the release machine asks a node about a deployment's history, under the root the node
 * holds for it: the attempts a release mirrors, whether a superseded version ever served, and what
 * the launcher of one invocation says of itself. The release machine names no file of the node.
 */
export function appsDeploymentHistoryCommands() {
  return [
    defineCliCommand({
      name: 'deployment-releases',
      description:
        'Answer the active and retained releases of a deployment under the root this node holds for it.',
      input: IdentityInput,
      output: DeploymentReleasesReadSchema,
      handler: async ({ input }) => {
        const identity = identityOf(input);
        try {
          const deploymentRoot = await readThisNodeDeploymentRoot({ identity });
          return DeploymentReleasesReadSchema.parse({
            schema: 'deployment-releases-read/v1',
            identity,
            ...(await readLocalDeploymentReleases(deploymentRoot)),
          });
        } catch (error) {
          throw refusedByNode(error);
        }
      },
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
    defineCliCommand({
      name: 'deployment-attempts',
      description:
        "Answer the finished attempts of a deployment's history as the records a release mirrors.",
      input: IdentityInput,
      output: DeploymentAttemptsReadSchema,
      handler: async ({ input }) => {
        const identity = identityOf(input);
        try {
          const deploymentRoot = await readThisNodeDeploymentRoot({ identity });
          return DeploymentAttemptsReadSchema.parse({
            schema: 'deployment-attempts-read/v1',
            identity,
            ...(await readDeploymentAttemptRecords(deploymentRoot)),
          });
        } catch (error) {
          throw refusedByNode(error);
        }
      },
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
    defineCliCommand({
      name: 'deployment-superseded',
      description:
        'Answer whether a superseded version of a deployment was attempted and never served.',
      input: IdentityInput.extend({
        unitId: z.string().min(1),
        version: z.string().min(1),
        sha: GitShaSchema,
      }),
      output: DeploymentSupersededReadSchema,
      handler: async ({ input }) => {
        const { unitId, version, sha, ...declared } = input;
        const identity = identityOf(declared);
        try {
          const placed = await readThisNodeDeploymentRegistry({ identity });
          return DeploymentSupersededReadSchema.parse({
            schema: 'deployment-superseded-read/v1',
            identity,
            state: await readDeploymentSuperseded({ ...placed, unitId, version, sha }),
          });
        } catch (error) {
          throw refusedByNode(error);
        }
      },
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
  ];
}
