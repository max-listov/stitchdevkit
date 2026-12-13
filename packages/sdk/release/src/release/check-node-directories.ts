import { isNodeDirectoryRefusal } from '../contract/node-directories.ts';
import { resolveReleaseObservationIdentity } from '../contract/observation.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import { nodeDirectoryQuestion } from '../deployment/deployment-directories.ts';
import { assertNodeDirectoriesReachable } from '../engine/node-directory-reach.ts';
import { askNodeDeploymentDirectories, NodeUnanswered } from '../transports/node-ask.ts';
import {
  type ReadDeploymentBindingOptions,
  ReleaseNodeBindingRefusal,
  readDeploymentBinding,
} from './project-node-binding.ts';

/** How a check asks the bound node; `apps deployment-directories` over SSH by default. */
export type AskNodeDirectories = typeof askNodeDeploymentDirectories;

/**
 * Whether every unit that declares a node directory reaches it on the node the deployment is bound
 * to, judged here with the judgement the release applies at admission. The node answers the facts
 * (`apps deployment-directories`): the directory its profile grants, its owner and mode, the uid
 * and groups of each account. A unit that cannot enter its directory is refused by the release only
 * after the tag is published, so the check says it first, in the release's own words.
 *
 * What the check cannot read it says it did not check, never that the directories are reachable:
 * a deployment bound to no node here, a node it cannot reach, a node whose DevKit predates the
 * question. A node that refuses a capability (no grant, no directory) refuses the check as it would
 * refuse the release.
 */
export async function checkNodeDirectories(input: {
  project: RepositoryReleaseProject;
  projectRoot: string;
  binding?: ReadDeploymentBindingOptions;
  ask?: AskNodeDirectories;
}): Promise<string | null> {
  const question = nodeDirectoryQuestion(input.project);
  const identity = resolveReleaseObservationIdentity(input.project);
  if (question.capabilities.length === 0 || !identity) return null;
  const target = `${identity.projectId}/${identity.environment}`;
  let node: string;
  try {
    ({ node } = await readDeploymentBinding(identity, input.binding ?? {}));
  } catch (error) {
    // tolerates: a deployment not bound on this machine yet has no node to ask; an invalid binding is refused as deploy refuses it.
    if (
      error instanceof ReleaseNodeBindingRefusal &&
      error.code === 'deployment-binding-missing'
    )
      return `→ node directories: not checked; ${target} is bound to no node on this machine yet`;
    throw error;
  }
  let answer: Awaited<ReturnType<AskNodeDirectories>>;
  try {
    answer = await (input.ask ?? askNodeDeploymentDirectories)({
      identity,
      ...question,
      node: {
        mode: 'ssh',
        sshHost: node,
        ...(input.project.sshAgent ? { sshAgent: input.project.sshAgent } : {}),
      },
      cwd: input.projectRoot,
    });
  } catch (error) {
    // tolerates: a node out of reach or older than the question leaves the directories unknown, and the line says so with the node's words.
    if (!(error instanceof NodeUnanswered) || isNodeDirectoryRefusal(error.refusal))
      throw error;
    return `→ node directories: not checked on node ${node}; ${error.message}`;
  }
  const accounts = new Map(
    answer.accounts.map((account) => [`${account.user}:${account.group}`, account]),
  );
  const directories = new Map(
    answer.directories.map((directory) => [directory.target, directory]),
  );
  await assertNodeDirectoriesReachable(
    {
      processSupervisor: input.project.processSupervisor,
      nodeDirectoryGrants: Object.fromEntries(
        answer.directories.map((directory) => [directory.capability, directory.target]),
      ),
    },
    {
      account: async (user, group) => {
        const account = accounts.get(`${user}:${group}`);
        if (!account)
          throw new Error(`node ${node} answered no account ${user}:${group}`);
        return account;
      },
      ownership: async (path) => {
        const directory = directories.get(path);
        if (!directory) throw new Error(`node ${node} answered no directory ${path}`);
        return directory;
      },
    },
  );
  return `→ node directories: every unit reaches ${question.capabilities.join(', ')} on node ${node}`;
}
