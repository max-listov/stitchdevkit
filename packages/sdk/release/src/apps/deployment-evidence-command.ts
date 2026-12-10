import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import {
  DeploymentEvidenceReadSchema,
  readDeploymentEvidence,
} from '../deployment/deployment-evidence.ts';
import { readThisNodeDeploymentRoot } from '../deployment/node-facts.ts';
import { refusedByNode } from './node-refusal.ts';

/**
 * Isolated `apps deployment-evidence` command queried over SSH on every release and rollback.
 * Kept out of traffic/env modules so evidence reads avoid loading traffic-switch or nginx drivers.
 */
export function appsDeploymentEvidenceCommand() {
  return [
    defineCliCommand({
      name: 'deployment-evidence',
      description:
        'Answer one evidence document of a deployment (a receipt, an attempt), under the root this node holds for it.',
      input: ReleaseObservationIdentitySchema.omit({ schemaVersion: true }).extend({
        evidence: z.string().min(1),
        optional: z.boolean().default(false),
      }),
      output: DeploymentEvidenceReadSchema,
      handler: async ({ input }) => {
        const { evidence, optional, ...declared } = input;
        const identity = ReleaseObservationIdentitySchema.parse({
          schemaVersion: 1,
          ...declared,
        });
        try {
          const deploymentRoot = await readThisNodeDeploymentRoot({ identity });
          return DeploymentEvidenceReadSchema.parse({
            schema: 'deployment-evidence-read/v1',
            identity,
            evidence,
            document: await readDeploymentEvidence(deploymentRoot, evidence, {
              optional,
            }),
          });
        } catch (error) {
          throw refusedByNode(error);
        }
      },
      present: ({ result }) => `${JSON.stringify(result)}\n`,
    }),
  ];
}
