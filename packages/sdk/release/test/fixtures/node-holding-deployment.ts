import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ReleaseObservationIdentity } from '../../src/contract/observation.ts';
import { nodePolicyDirectory } from '../../src/deployment/node-facts.ts';
import { assignDeploymentRoot } from '../../src/deployment/roots.ts';
import { NODE_PROFILE_FILE } from '../../src/node/policy/node-profile-contract.ts';
import { bundledAppsCli } from './bundled-apps-cli.ts';
import { openSshStandIn } from './openssh-stand-in.ts';

/**
 * A node under `root` that holds one deployment at `runtimeRoot`, the way a node holds a root it
 * registered, and an `ssh` that reaches it: the remote command runs here, with the source `apps`
 * on its path answering from the node's own root. A question the release machine puts to the node
 * about that deployment is answered by the real command, from the root the node holds.
 */
export async function nodeHoldingDeployment(input: {
  root: string;
  identity: ReleaseObservationIdentity;
  runtimeRoot: string;
}): Promise<{ nodeRoot: string; stateRoot: string; binRoot: string; ssh: string }> {
  const nodeRoot = path.join(input.root, 'node');
  const stateRoot = path.join(input.root, 'node-state');
  const binRoot = path.join(input.root, 'node-bin');
  const policy = nodePolicyDirectory(nodeRoot);
  await mkdir(policy, { recursive: true });
  await mkdir(binRoot, { recursive: true });
  await writeFile(
    path.join(policy, NODE_PROFILE_FILE),
    `${JSON.stringify({
      schema: 'node-profile/v1',
      appsRoot: path.join(input.root, 'node-apps'),
      envRoot: path.join(input.root, 'node-env'),
    })}\n`,
  );
  await writeFile(
    path.join(policy, 'apps-profile.json'),
    `${JSON.stringify({
      schema: 'host-apps-profile/v1',
      mode: 'systemd',
      nodeId: 'fixture-node',
      environment: input.identity.environment,
      stateRoot,
    })}\n`,
  );
  await assignDeploymentRoot({
    stateRoot,
    identity: input.identity,
    declaredRoot: input.runtimeRoot,
  });
  const apps = path.join(binRoot, 'apps');
  const appsCli = await bundledAppsCli();
  await writeFile(
    apps,
    `#!/usr/bin/env bash\nexec env DEVKIT_NODE_ROOT=${JSON.stringify(nodeRoot)} ${JSON.stringify(process.execPath)} ${JSON.stringify(appsCli)} "$@"\n`,
  );
  await chmod(apps, 0o755);
  const ssh = path.join(binRoot, 'ssh');
  await writeFile(
    ssh,
    openSshStandIn(
      `export PATH=${JSON.stringify(binRoot)}:"$PATH"\nexec /bin/bash -c "$2"`,
    ),
  );
  await chmod(ssh, 0o755);
  return { nodeRoot, stateRoot, binRoot, ssh };
}
