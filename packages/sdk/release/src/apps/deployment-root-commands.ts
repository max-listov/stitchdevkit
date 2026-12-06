import path from 'node:path';
import { defineCliCommand } from 'stitchkit/cli';
import { z } from 'zod';
import { absolutePath } from '../../../src/absolute-path.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import {
  DeploymentRetiredManifestResultSchema,
  describeDeploymentRetiredManifest,
  readRetiredDeploymentArtifactManifest,
} from '../deployment/retired-manifest.ts';
import {
  DeploymentRetirementStateSchema,
  describeDeploymentRetirementState,
  readDeploymentRetirementState,
} from '../deployment/retirement-state.ts';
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

const DeploymentIdentityInputSchema = z.strictObject({
  projectId: ReleaseObservationIdentitySchema.shape.projectId,
  deploymentId: ReleaseObservationIdentitySchema.shape.deploymentId,
  environment: ReleaseObservationIdentitySchema.shape.environment,
});

const RelocateDeploymentRootInputSchema = z.strictObject({
  projectId: ReleaseObservationIdentitySchema.shape.projectId,
  deploymentId: ReleaseObservationIdentitySchema.shape.deploymentId,
  environment: ReleaseObservationIdentitySchema.shape.environment,
  to: absolutePath('target runtime root must be an absolute path'),
});

const RetiredDeploymentManifestInputSchema = z.strictObject({
  projectId: ReleaseObservationIdentitySchema.shape.projectId,
  deploymentId: ReleaseObservationIdentitySchema.shape.deploymentId,
  environment: ReleaseObservationIdentitySchema.shape.environment,
  'distribution-dir': absolutePath('distribution-dir must be an absolute path'),
  'relative-path': z.string().min(1),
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
    defineCliCommand({
      name: 'deployment-retirement-state',
      description:
        'Inspect whether a deployment identity on this node is active, retired, incomplete, or absent.',
      input: DeploymentIdentityInputSchema,
      output: DeploymentRetirementStateSchema,
      handler: async ({ input }) => {
        const resolved = await resolveLocation();
        const identity = ReleaseObservationIdentitySchema.parse({
          schemaVersion: 1,
          projectId: input.projectId,
          deploymentId: input.deploymentId,
          environment: input.environment,
        });
        try {
          return await readDeploymentRetirementState({
            stateRoot: resolved.stateRoot,
            catalogFile: resolved.catalogFile,
            observationStateRoot: resolved.observationStateRoot,
            identity,
          });
        } catch (error) {
          return DeploymentRetirementStateSchema.parse({
            schema: 'deployment-retirement-state/v1',
            status: 'corrupt',
            identity,
            detail: error instanceof Error ? error.message : String(error),
          });
        }
      },
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : `${describeDeploymentRetirementState(result)}\n`,
      exitCode: (result) => (result.status === 'corrupt' ? 1 : 0),
    }),
    defineCliCommand({
      name: 'deployment-retired-manifest',
      description:
        'Read a relocated artifact manifest inside a cleanly retired deployment root on this node.',
      input: RetiredDeploymentManifestInputSchema,
      output: DeploymentRetiredManifestResultSchema,
      handler: async ({ input }) => {
        const resolved = await resolveLocation();
        const identity = ReleaseObservationIdentitySchema.parse({
          schemaVersion: 1,
          projectId: input.projectId,
          deploymentId: input.deploymentId,
          environment: input.environment,
        });
        return readRetiredDeploymentArtifactManifest({
          stateRoot: resolved.stateRoot,
          catalogFile: resolved.catalogFile,
          observationStateRoot: resolved.observationStateRoot,
          identity,
          distributionDir: input['distribution-dir'],
          relativePath: input['relative-path'],
        });
      },
      present: ({ result, options }) =>
        options.json
          ? `${JSON.stringify(result)}\n`
          : `${describeDeploymentRetiredManifest(result)}\n`,
      exitCode: (result) => (result.status === 'refused' ? 1 : 0),
    }),
  ];
}
