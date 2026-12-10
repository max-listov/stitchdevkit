import type { ReleaseObservationIdentity } from '../../src/contract/observation.ts';
import { boundReleaseProject } from './bound-release-project.ts';
import { portableProject } from './portable-project.ts';

/** The deployment the verify host serves, by the identity its node holds it under. */
export const VERIFY_HOST_IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: portableProject.id,
  deploymentId: 'primary',
  environment: 'production',
};

/** The project a verify host releases: the portable one, observed, its attempt under `runtimeRoot`. */
export function verifyHostProject(runtimeRoot: string) {
  return boundReleaseProject({
    ...portableProject,
    runtimeRoot,
    observation: {
      enabled: true,
      deploymentId: VERIFY_HOST_IDENTITY.deploymentId,
      environment: VERIFY_HOST_IDENTITY.environment,
    },
    attemptReportFile: 'runtime/attempt.json',
    database: undefined,
  });
}
