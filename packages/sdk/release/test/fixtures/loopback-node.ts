import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ReleaseNodeFacts } from '../../src/contract/node-facts-schema.ts';
import type { ReleaseObservationIdentity } from '../../src/contract/observation.ts';
import {
  bindReleaseProject,
  type ReachableReleaseProject,
  type RepositoryReleaseProject,
  reachableReleaseProject,
} from '../../src/contract/project.ts';
import {
  type DeploymentFactsRead,
  nodePolicyDirectory,
  resolveReleaseNodeFacts,
} from '../../src/deployment/node-facts.ts';
import { deploymentBindingRelativePath } from '../../src/node/policy/deployment-binding-contract.ts';
import type { NodeProfile } from '../../src/node/settings/node-profile.ts';
import { bundledAppsCli } from './bundled-apps-cli.ts';
import { writeNodeSettings } from './node-settings.ts';

/** The deployment the loopback project releases, observed or not. */
const LOOPBACK_IDENTITY: ReleaseObservationIdentity = {
  schemaVersion: 1,
  projectId: 'loopback',
  deploymentId: 'primary',
  environment: 'production',
};

/** The alias the loopback node answers SSH by, and the one the release machine binds. */
const LOOPBACK_ALIAS = 'loopback-host';

export interface LoopbackNode {
  /** The root the node's `/etc` lives under: its profile and the deployment's binding. */
  nodeRoot: string;
  /** What the node answers about the deployment. */
  answer: DeploymentFactsRead;
  /** What the release machine binds: the node, then its facts with the root it stages under. */
  node: { sshHost: string; facts: ReleaseNodeFacts };
  /** A project bound to the node the way the runner binds it on the release machine. */
  bind: (project: RepositoryReleaseProject) => ReachableReleaseProject;
}

/**
 * The loopback node and the release machine are one machine under a scratch root. The node keeps
 * its profile there and places the deployment by it; the release machine's binding names the node
 * by the alias its SSH answers to; and the node answers through an `apps` on the stand-in's path,
 * the source CLI on the node's root. The release machine binds what the node would answer.
 */
export async function stageLoopbackNode(input: {
  root: string;
  binRoot: string;
}): Promise<LoopbackNode> {
  const nodeRoot = path.join(input.root, 'node');
  const nodeProfile: NodeProfile = {
    appsRoot: path.join(input.root, 'apps'),
    envRoot: path.join(input.root, 'etc'),
  };
  const policy = nodePolicyDirectory(nodeRoot);
  const bindingFile = path.join(
    policy,
    deploymentBindingRelativePath({
      project: LOOPBACK_IDENTITY.projectId,
      environment: LOOPBACK_IDENTITY.environment,
    }),
  );
  await mkdir(path.dirname(bindingFile), { recursive: true });
  await writeNodeSettings(policy, {
    'apps-root': path.join(input.root, 'apps'),
    'env-root': path.join(input.root, 'etc'),
  });
  await writeFile(
    bindingFile,
    `${JSON.stringify({
      schema: 'deployment-binding/v1',
      project: LOOPBACK_IDENTITY.projectId,
      environment: LOOPBACK_IDENTITY.environment,
      node: LOOPBACK_ALIAS,
    })}\n`,
  );
  await mkdir(input.binRoot, { recursive: true });
  const apps = path.join(input.binRoot, 'apps');
  const appsCli = await bundledAppsCli();
  await writeFile(
    apps,
    `#!/bin/sh\nDEVKIT_NODE_ROOT=${JSON.stringify(nodeRoot)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(appsCli)} "$@"\n`,
  );
  await chmod(apps, 0o755);
  const answer = await resolveReleaseNodeFacts({
    identity: LOOPBACK_IDENTITY,
    environmentLink: '.env',
    nodeProfile,
    stateRoot: null,
  });
  /* The release machine stages under the root the node will use, as `releaseMachineProject` does. */
  const facts: ReleaseNodeFacts = { ...answer.facts, runtimeRoot: answer.deploymentRoot };
  return {
    nodeRoot,
    answer,
    node: { sshHost: LOOPBACK_ALIAS, facts },
    bind: (project) =>
      reachableReleaseProject(bindReleaseProject(project, facts), LOOPBACK_ALIAS),
  };
}
