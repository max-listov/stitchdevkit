import type { ReleaseProcessContext } from '../contract/adapters.ts';
import type { ReleaseActivationAttempt } from '../managed-application/application-activation-attempt.ts';
import { createReleaseLayout } from './layout.ts';
import type { ReleaseOptions } from './options-schema.ts';

/**
 * What a supervisor is told about the release it serves, assembled once: where the release is,
 * the node's profile and what the node issued the deployment. `activation` names the attempt
 * when the supervisor is asked on behalf of one. A context built by hand elsewhere leaves out
 * whichever optional field its author did not think of, and looks complete while it does.
 */
export function releaseProcessContextFor(
  options: ReleaseOptions,
  activation?: ReleaseActivationAttempt | null,
): ReleaseProcessContext {
  const layout = createReleaseLayout(options);
  return {
    ...(activation === undefined ? {} : { activation }),
    project: options.project,
    sha: options.sha,
    releaseRoot: layout.releaseRoot,
    currentLink: layout.currentLink,
    stateRoot: layout.stateRoot,
    nodeProfileFile: options.nodeProfileFile,
    issuedPorts: options.nodeIssuedPorts,
    issuedStandbyPorts: options.nodeIssuedStandbyPorts,
    issuedDatabase: options.nodeIssuedDatabase,
  };
}
