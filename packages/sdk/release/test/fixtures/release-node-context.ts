import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import type { ReleaseObservationIdentity } from '../../src/contract/observation.ts';
import {
  nodePolicyDirectory,
  readThisNodeDeploymentFacts,
} from '../../src/deployment/node-facts.ts';
import { deploymentBindingRelativePath } from '../../src/node/policy/deployment-binding-contract.ts';
import { NODE_PROFILE_FILE } from '../../src/node/policy/node-profile-contract.ts';
import type { ReleaseNodeBindingContext } from '../../src/release/project-node-binding.ts';

const tempRoot = temporaryRoots();

/**
 * A machine that is both the release machine and the node, under a scratch root: the deployment
 * is bound to `node`, the node's profile places it under the scratch root, and the node is asked
 * through the reader `apps deployment-facts` answers with. What the runner then binds is exactly
 * what `devkit-release bind` and a real node would give it.
 */
export async function releaseNodeContext(
  identity: Omit<ReleaseObservationIdentity, 'schemaVersion'>,
  options: { node?: string } = {},
): Promise<ReleaseNodeBindingContext & { targetRoot: string; appsRoot: string }> {
  const targetRoot = await tempRoot('release-node-context-');
  const appsRoot = path.join(targetRoot, 'srv/apps');
  const configDir = nodePolicyDirectory(targetRoot);
  const bindingFile = path.join(
    configDir,
    deploymentBindingRelativePath({
      project: identity.projectId,
      environment: identity.environment,
    }),
  );
  await mkdir(path.dirname(bindingFile), { recursive: true });
  await writeFile(
    path.join(configDir, NODE_PROFILE_FILE),
    `${JSON.stringify({ schema: 'node-profile/v1', appsRoot, envRoot: path.join(targetRoot, 'etc/apps') })}\n`,
  );
  await writeFile(
    bindingFile,
    `${JSON.stringify({
      schema: 'deployment-binding/v1',
      project: identity.projectId,
      environment: identity.environment,
      node: options.node ?? 'node.example.com',
    })}\n`,
  );
  return {
    targetRoot,
    appsRoot,
    askNode: async (request) =>
      readThisNodeDeploymentFacts({
        identity: request.identity,
        environmentLink: request.environmentLink,
        targetRoot,
      }),
  };
}
