import path from 'node:path';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { ReleaseProject } from '../contract/project.ts';
import { ReleaseRefusal } from '../contract/release-refusal.ts';
import {
  nodePolicyDirectory,
  readLocalNodeProfile,
  resolveReleaseNodeFacts,
} from '../deployment/node-facts.ts';

/**
 * A runner handed the node's apps root (`--node-runtime-base`) runs a project the release machine
 * bound to what a node answered. The runner is on a node, so before it files anything in this
 * node's registry it asks its own node the same question, through the same reader, and refuses a
 * binding this node would not give: an answer of another node, or of another root of this one
 * (a test node, a staged root), would otherwise be registered as this node's deployment.
 */
export async function assertBoundToThisNode(input: {
  project: ReleaseProject;
  nodeRuntimeBase: string | undefined;
  nodeStateRoot: string | undefined;
  /** The node's root; absent means this machine's, as the runner on it reads it. */
  targetRoot?: string;
}): Promise<void> {
  const root = input.targetRoot === undefined ? {} : { targetRoot: input.targetRoot };
  const identity = resolveReleaseObservationIdentity(input.project);
  if (input.nodeRuntimeBase === undefined || identity === null) return;
  const answer = await resolveReleaseNodeFacts({
    identity,
    environmentLink: input.project.environmentLink,
    nodeProfile: await readLocalNodeProfile(root),
    stateRoot: input.nodeStateRoot ?? null,
  });
  const bound: [string, string | undefined, string][] = [
    ['the apps root', input.nodeRuntimeBase, answer.appsRoot],
    ['repositoryRoot', input.project.repositoryRoot, answer.facts.repositoryRoot],
    ['environmentFile', input.project.environmentFile, answer.facts.environmentFile],
    ['runtimeRoot', input.project.runtimeRoot, answer.deploymentRoot],
    [
      'productRelease.registryFile',
      input.project.productRelease?.registryFile,
      answer.facts.productReleaseRegistryFile,
    ],
  ];
  const differ = bound.filter(
    ([, said, node]) => said !== undefined && path.resolve(said) !== path.resolve(node),
  );
  if (differ.length === 0) return;
  throw new ReleaseRefusal(
    'node-facts-foreign',
    `this release was bound to facts this node does not answer (${differ
      .map(([field, said, node]) => `${field} ${said}, this node: ${node}`)
      .join(
        '; ',
      )}); the release machine asked another node, or this node under another root than ${nodePolicyDirectory(input.targetRoot)}. Bind the deployment to the node it runs on (devkit bind ${identity.environment} --node <ssh alias>) and release again`,
  );
}
