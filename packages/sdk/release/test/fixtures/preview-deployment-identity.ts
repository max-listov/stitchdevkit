import { z } from 'zod';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../../src/contract/observation.ts';

/**
 * The identity of one ephemeral run.
 *
 * The run id enters the environment, so two runs of one project are two
 * deployments with two keys — and everything keyed by the deployment (root,
 * port, state, database) separates without anyone remembering to separate it.
 */
export function previewDeploymentIdentity(input: {
  projectId: string;
  deploymentId?: string;
  runId: string;
}): ReleaseObservationIdentity {
  return ReleaseObservationIdentitySchema.parse({
    schemaVersion: 1,
    projectId: input.projectId,
    deploymentId: input.deploymentId ?? 'primary',
    environment: `preview-${z
      .string()
      .regex(/^[a-z0-9][a-z0-9-]*$/)
      .parse(input.runId)}`,
  });
}
