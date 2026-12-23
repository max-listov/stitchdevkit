import path from 'node:path';
import { z } from 'zod';
import { AbsolutePathSchema } from '../../../src/absolute-path.ts';
import { readBoundedRegularFile } from '../../../src/bounded-file.ts';
import { isMissing, lstatOrNull } from '../../../src/fs-presence.ts';
import { loadOnDemand } from '../../../src/load-on-demand.ts';
import {
  type ReleaseNodeFacts,
  ReleaseNodeFactsSchema,
} from '../contract/node-facts-schema.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import {
  NODE_PROFILE_FILE,
  type NodeProfile,
  NodeProfileSchema,
} from '../node/policy/node-profile-contract.ts';
import { nodeProfileWriteCommand } from '../node/policy/node-profile-migration.ts';
import { parseNodePolicyDocument } from '../node/policy/parse-document.ts';
import { PortRangeSchema } from './reservation-contract.ts';
import {
  DEPLOYMENT_REPOSITORY_DIRECTORY,
  type DeploymentRootRegistry,
  describeDeploymentRootConflict,
  inspectDeploymentRoot,
  PRODUCT_REGISTRY_RELATIVE_SEGMENTS,
  readDeploymentRootRegistry,
  rootEntry,
} from './roots.ts';
import {
  type RunningDeploymentLayout,
  readRunningDeploymentLayout,
  recordDeploymentLayout,
} from './running-layout.ts';

const EMPTY_REGISTRY: DeploymentRootRegistry = {
  schema: 'deployment-roots/v1',
  revision: 0,
  deployments: [],
};

const MAX_NODE_PROFILE_BYTES = 65_536;

/**
 * `deployment-facts-read/v1`: what a node answers about one deployment, read on the node by
 * `resolveReleaseNodeFacts` and asked from the release machine with `apps deployment-facts`.
 *
 * `deploymentRoot` is the root the deployment has or will be issued; `facts.runtimeRoot` is present
 * only where the node already holds that root, so the engine issues the rest under its apps root.
 */
export const DeploymentFactsReadSchema = z.strictObject({
  schema: z.literal('deployment-facts-read/v1'),
  identity: ReleaseObservationIdentitySchema,
  deploymentRoot: AbsolutePathSchema,
  appsRoot: AbsolutePathSchema,
  /** The range the node issues ports from, when its profile names one. */
  portRange: PortRangeSchema.optional(),
  facts: ReleaseNodeFactsSchema,
});
export type DeploymentFactsRead = z.infer<typeof DeploymentFactsReadSchema>;

/** A command on the node that cannot answer, by its code, with the command that fixes it. */
export class ReleaseNodeFactsRefusal extends ReleaseRefusal {
  constructor(
    override readonly code:
      | 'node-profile-missing'
      | 'node-profile-invalid'
      | 'deployment-root-ambiguous'
      | 'deployment-environment-unrecorded',
    message: string,
  ) {
    super(code, message);
    this.name = 'ReleaseNodeFactsRefusal';
  }
}

/** Where this machine keeps its node policy: the directory of `apps-profile.json`. */
export function nodePolicyDirectory(targetRoot?: string): string {
  return path.dirname(
    hostAppsPlatformPaths(targetRoot === undefined ? {} : { targetRoot }).profileFile,
  );
}

/**
 * The node profile of this machine, read the one way every caller reads it. A machine that holds
 * none is refused by name with the command that writes it; nothing stands in for its layout.
 */
export async function readLocalNodeProfile(
  input: { targetRoot?: string } = {},
): Promise<NodeProfile> {
  const file = path.join(nodePolicyDirectory(input.targetRoot), NODE_PROFILE_FILE);
  let text: string;
  try {
    text = await readBoundedRegularFile(file, MAX_NODE_PROFILE_BYTES);
  } catch (cause) {
    if (!isMissing(cause)) throw cause;
    throw new ReleaseNodeFactsRefusal(
      'node-profile-missing',
      `this node holds no ${file}; write it from the layout the node already uses: ${nodeProfileWriteCommand()}`,
    );
  }
  const parsed = parseNodePolicyDocument(
    text,
    NodeProfileSchema,
    'node-profile-unreadable',
    'node-profile/v1',
    file,
  );
  if (!parsed.ok)
    throw new ReleaseNodeFactsRefusal('node-profile-invalid', parsed.refused.said);
  return parsed.data;
}

/**
 * What this machine answers about a deployment, as a node: its profile, its state root and its
 * registry. `apps deployment-facts` and the runner on the node both answer through this one reader.
 */
export async function readThisNodeDeploymentFacts(input: {
  identity: ReleaseObservationIdentity;
  environmentLink: string;
  targetRoot?: string;
}): Promise<DeploymentFactsRead> {
  const root = input.targetRoot === undefined ? {} : { targetRoot: input.targetRoot };
  return resolveReleaseNodeFacts({
    identity: input.identity,
    environmentLink: input.environmentLink,
    nodeProfile: await readLocalNodeProfile(root),
    stateRoot: await readThisNodeStateRoot(root),
  });
}

/** The root this node holds, or would issue, for a deployment: what its evidence lives under. */
export async function readThisNodeDeploymentRoot(input: {
  identity: ReleaseObservationIdentity;
  targetRoot?: string;
}): Promise<string> {
  const root = input.targetRoot === undefined ? {} : { targetRoot: input.targetRoot };
  const stateRoot = await readThisNodeStateRoot(root);
  const { deploymentRoot } = await resolveNodeDeploymentRoot({
    identity: input.identity,
    nodeProfile: await readLocalNodeProfile(root),
    registry:
      stateRoot === null ? EMPTY_REGISTRY : await readDeploymentRootRegistry(stateRoot),
  });
  return deploymentRoot;
}

/**
 * The root this node holds for a deployment and the product registry it publishes into there:
 * what a question about its published versions reads, with no environment file to answer.
 */
export async function readThisNodeDeploymentRegistry(input: {
  identity: ReleaseObservationIdentity;
  targetRoot?: string;
}): Promise<{ deploymentRoot: string; registryFile: string }> {
  const deploymentRoot = await readThisNodeDeploymentRoot(input);
  const layout = await readRunningDeploymentLayout(deploymentRoot, '.env');
  return {
    deploymentRoot,
    registryFile: productRegistryOf(input.identity, deploymentRoot, layout),
  };
}

/** This node's state root, from its apps profile; null on a machine that has none. */
async function readThisNodeStateRoot(root: {
  targetRoot?: string;
}): Promise<string | null> {
  const { profileFile } = hostAppsPlatformPaths(root);
  if (!(await Bun.file(profileFile).exists())) return null;
  // load-on-demand: a machine without a profile file never parses one.
  const { readHostAppsProfile } = await loadOnDemand(
    () => import('../host-apps/profile.ts'),
  );
  return (await readHostAppsProfile({ profileFile })).stateRoot;
}

/**
 * The root a deployment has on this node, and whether the node already holds it there.
 *
 * The registry's root wins. A primary production deployment the registry does not hold may still
 * run here, released before the node kept a registry or by a node without one: a root at the
 * conventional place (`<appsRoot>/<projectId>`, the place a declaration named before roots were
 * issued) or at the issued place is that deployment, taken as it is and never moved. Non-primary
 * or non-production deployments check only their issued place so a secondary environment such as
 * `stage` never adopts an unregistered `<appsRoot>/<projectId>` belonging to production. Both
 * present is a question only the operator can answer, and it is refused by name.
 */
async function resolveNodeDeploymentRoot(input: {
  identity: ReleaseObservationIdentity;
  nodeProfile: NodeProfile;
  registry: DeploymentRootRegistry;
}): Promise<{ deploymentRoot: string; held: boolean }> {
  const assignment = inspectDeploymentRoot({
    registry: input.registry,
    identity: input.identity,
    issuedBase: input.nodeProfile.appsRoot,
  });
  if (assignment.status !== 'assigned')
    throw new Error(describeDeploymentRootConflict(assignment));
  if (rootEntry(input.registry, input.identity) !== undefined)
    return { deploymentRoot: assignment.runtimeRoot, held: true };
  const conventional = path.join(input.nodeProfile.appsRoot, input.identity.projectId);
  const candidates =
    input.identity.deploymentId === 'primary' &&
    input.identity.environment === 'production'
      ? [assignment.runtimeRoot, conventional]
      : [assignment.runtimeRoot];
  const owned = new Set(input.registry.deployments.map((entry) => entry.runtimeRoot));
  const present: string[] = [];
  for (const root of candidates)
    if (!owned.has(root) && (await lstatOrNull(root))?.isDirectory()) present.push(root);
  if (present.length > 1)
    throw new ReleaseNodeFactsRefusal(
      'deployment-root-ambiguous',
      `${describeIdentity(input.identity)} is in no registry entry of this node, and both ${present.join(' and ')} exist; keep the root it runs from, move the other aside, and release again`,
    );
  const [running] = present;
  return running === undefined
    ? { deploymentRoot: assignment.runtimeRoot, held: false }
    : { deploymentRoot: running, held: true };
}

/** The registry a running deployment publishes into; the standard place for any other. */
function productRegistryOf(
  identity: ReleaseObservationIdentity,
  deploymentRoot: string,
  layout: RunningDeploymentLayout,
): string {
  const found = layout.status === 'running' ? layout.productRegistries : [];
  if (found.length > 1)
    throw new ReleaseNodeFactsRefusal(
      'deployment-root-ambiguous',
      `${describeIdentity(identity)} holds more than one product registry (${found.join(', ')}); keep the one it publishes into, move the others aside, and release again`,
    );
  return found[0] ?? path.join(deploymentRoot, ...PRODUCT_REGISTRY_RELATIVE_SEGMENTS);
}

function describeIdentity(identity: ReleaseObservationIdentity): string {
  return `${identity.projectId}/${identity.deploymentId}/${identity.environment}`;
}

/**
 * What only this node can say about a deployment, derived once from its profile, its registry and
 * the layout its engine left.
 *
 * The root comes from `resolveNodeDeploymentRoot`. A deployment that runs keeps the repository and
 * the environment file its engine released it with (`readRunningDeploymentLayout`); the profile
 * places only a deployment that does not run yet: `<root>/repo.git` and `<envRoot>/<id>/<env>.env`.
 * A running deployment whose environment file its layout does not name is refused with the command
 * that records it, never given a new, empty one.
 */
export async function resolveReleaseNodeFacts(input: {
  identity: ReleaseObservationIdentity;
  environmentLink: string;
  nodeProfile: NodeProfile;
  /** The node's state root; null on a machine without one, which then holds no registry. */
  stateRoot: string | null;
}): Promise<DeploymentFactsRead> {
  const registry =
    input.stateRoot === null
      ? EMPTY_REGISTRY
      : await readDeploymentRootRegistry(input.stateRoot);
  const { deploymentRoot, held } = await resolveNodeDeploymentRoot({
    identity: input.identity,
    nodeProfile: input.nodeProfile,
    registry,
  });
  const layout = await readRunningDeploymentLayout(deploymentRoot, input.environmentLink);
  if (layout.status === 'running' && layout.environmentFile === null)
    throw new ReleaseNodeFactsRefusal(
      'deployment-environment-unrecorded',
      `${describeIdentity(input.identity)} runs from ${deploymentRoot}, and neither its layout record nor its current release names its environment file; record the file it runs with: apps deployment-layout ${input.identity.projectId} ${input.identity.deploymentId} ${input.identity.environment} --environmentFile <file>`,
    );
  const environmentFile =
    layout.status === 'running' && layout.environmentFile !== null
      ? layout.environmentFile
      : path.join(
          input.nodeProfile.envRoot,
          input.identity.projectId,
          `${input.identity.environment}.env`,
        );
  const facts: ReleaseNodeFacts = {
    repositoryRoot:
      (layout.status === 'running' ? layout.repositoryRoot : null) ??
      path.join(deploymentRoot, DEPLOYMENT_REPOSITORY_DIRECTORY),
    environmentFile,
    /* A root the node holds is named; without a state root the engine cannot issue one either. */
    ...(held || input.stateRoot === null ? { runtimeRoot: deploymentRoot } : {}),
    productReleaseRegistryFile: productRegistryOf(input.identity, deploymentRoot, layout),
    ...(input.nodeProfile.webServer ? { webServer: input.nodeProfile.webServer } : {}),
  };
  return DeploymentFactsReadSchema.parse({
    schema: 'deployment-facts-read/v1',
    identity: input.identity,
    deploymentRoot,
    appsRoot: input.nodeProfile.appsRoot,
    ...(input.nodeProfile.ports ? { portRange: input.nodeProfile.ports } : {}),
    facts,
  });
}

/**
 * Record the environment file a running deployment uses, where its layout names none: the action
 * of `deployment-environment-unrecorded`. The file must exist; the repository is the one the
 * current release belongs to.
 */
export async function recordThisNodeDeploymentEnvironment(input: {
  identity: ReleaseObservationIdentity;
  environmentFile: string;
  targetRoot?: string;
}): Promise<DeploymentFactsRead> {
  const environmentFile = path.resolve(input.environmentFile);
  if (!(await lstatOrNull(environmentFile))?.isFile())
    throw new ReleaseNodeFactsRefusal(
      'deployment-environment-unrecorded',
      `${environmentFile} is not a file on this node; name the environment file ${describeIdentity(input.identity)} runs with`,
    );
  const root = input.targetRoot === undefined ? {} : { targetRoot: input.targetRoot };
  const nodeProfile = await readLocalNodeProfile(root);
  const stateRoot = await readThisNodeStateRoot(root);
  const registry =
    stateRoot === null ? EMPTY_REGISTRY : await readDeploymentRootRegistry(stateRoot);
  const { deploymentRoot } = await resolveNodeDeploymentRoot({
    identity: input.identity,
    nodeProfile,
    registry,
  });
  const layout = await readRunningDeploymentLayout(deploymentRoot, '.env');
  if (layout.status !== 'running')
    throw new ReleaseNodeFactsRefusal(
      'deployment-environment-unrecorded',
      `${deploymentRoot} runs no release; a deployment that does not run yet is placed by the node profile`,
    );
  await recordDeploymentLayout({
    runtimeRoot: deploymentRoot,
    repositoryRoot:
      layout.repositoryRoot ?? path.join(deploymentRoot, DEPLOYMENT_REPOSITORY_DIRECTORY),
    environmentFile,
  });
  return await readThisNodeDeploymentFacts({
    identity: input.identity,
    environmentLink: '.env',
    ...root,
  });
}
