import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import {
  DeploymentLauncherReadSchema,
  readDeploymentLauncher,
} from '../deployment/deployment-launcher-read.ts';
import { readThisNodeDeploymentRoot } from '../deployment/node-facts.ts';
import { ReleaseInvocationIdSchema } from '../engine/schema-core.ts';
import { refusedByNode } from './node-refusal.ts';

/**
 * Isolated `apps deployment-launcher` command polled during every direct release observation.
 * Kept out of the broader history module so polling loads only node-root resolution and the
 * staged observer runner.
 */
export function appsDeploymentLauncherCommand() {
  return [
    defineCliCommand({
      name: 'deployment-launcher',
      description:
        'Answer what the launcher of one release invocation says of itself, from the observer it left.',
      input: ReleaseObservationIdentitySchema.omit({ schemaVersion: true }).extend({
        invocationId: ReleaseInvocationIdSchema,
        sha: GitShaSchema,
        progressFrom: z.coerce.number().int().nonnegative().default(0),
        timeoutMs: z.coerce.number().int().positive().default(30_000),
      }),
      output: DeploymentLauncherReadSchema,
      handler: async ({ input }) => {
        const { invocationId, sha, progressFrom, timeoutMs, ...declared } = input;
        const identity = ReleaseObservationIdentitySchema.parse({
          schemaVersion: 1,
          ...declared,
        });
        try {
          const deploymentRoot = await readThisNodeDeploymentRoot({ identity });
          return DeploymentLauncherReadSchema.parse({
            schema: 'deployment-launcher-read/v1',
            identity,
            invocationId,
            ...(await readDeploymentLauncher({
              deploymentRoot,
              invocationId,
              sha,
              progressFrom,
              timeoutMs,
            })),
          });
        } catch (error) {
          throw refusedByNode(error);
        }
      },
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
  ];
}
