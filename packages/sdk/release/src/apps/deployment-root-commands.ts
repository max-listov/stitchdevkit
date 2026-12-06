import path from 'node:path';
import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import {
  DeploymentRootRelocationResultSchema,
  describeDeploymentRootRelocation,
  relocateDeploymentRoot,
} from '../deployment/root-relocation.ts';
import { nodeObservationStateRootForContext } from '../host-apps/paths.ts';
import { readHostAppsProfile } from '../host-apps/profile.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';

export interface DeploymentRootCommandLocation {
  stateRoot: string;
  catalogFile: string;
  observationStateRoot: string;
  profileFile?: string;
}

const RelocateDeploymentRootInputSchema = z.strictObject({
  projectId: ReleaseObservationIdentitySchema.shape.projectId,
  deploymentId: ReleaseObservationIdentitySchema.shape.deploymentId,
  environment: ReleaseObservationIdentitySchema.shape.environment,
  to: absolutePath('target runtime root must be an absolute path'),
});

/**
 * Operator command for relocating a retired deployment's recorded runtime root without
 * hand-editing `deployment-roots.json` or breaking node release observation checkpoints.
 */
export function appsDeploymentRootCommands(location?: DeploymentRootCommandLocation) {
  const resolveLocation = async (): Promise<DeploymentRootCommandLocation> => {
    if (location) return location;
    const profileFile = await resolveHostAppsProfileFile({});
    const profile = await readHostAppsProfile({ profileFile });
    const stateRoot = profile.stateRoot;
    return {
      stateRoot,
      catalogFile: path.join(stateRoot, 'catalog.json'),
      observationStateRoot: nodeObservationStateRootForContext({
        stateRoot,
        profileFile,
      }),
      profileFile,
    };
  };
  return [
    defineCliCommand({
      name: 'deployment-root-relocate',
      description:
        'Relocate the recorded runtime root of a retired deployment identity on this node.',
      input: RelocateDeploymentRootInputSchema,
      output: DeploymentRootRelocationResultSchema,
      handler: async ({ input }) => {
        const resolved = await resolveLocation();
        const identity = ReleaseObservationIdentitySchema.parse({
          schemaVersion: 1,
          projectId: input.projectId,
          deploymentId: input.deploymentId,
          environment: input.environment,
        });
        return relocateDeploymentRoot({
          stateRoot: resolved.stateRoot,
          catalogFile: resolved.catalogFile,
          observationStateRoot: resolved.observationStateRoot,
          profileFile: resolved.profileFile,
          identity,
          targetRuntimeRoot: input.to,
        });
      },
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : `${describeDeploymentRootRelocation(result)}\n`,
      exitCode: (result) =>
        result.status === 'relocated' || result.status === 'unchanged' ? 0 : 1,
    }),
  ];
}
