import { hasRoutedSystemdRoles } from '../adapters/systemd-switch-roles.ts';
import type { RepositoryReleaseProject } from '../contract/project.ts';
import type { TrafficSwitchingExplanation } from '../contract/traffic-switching.ts';
import type {
  DeploymentTrafficRead,
  NodeTrafficAnswer,
} from '../deployment/deployment-traffic.ts';
import { deploymentIdentityOf } from './project-node-binding.ts';

/**
 * What `explain` says the next release does with the routes' traffic, for a project whose supervisor
 * puts roles behind the node's traffic switch; nothing for one that does not.
 *
 * The project's own `explain` reads no node: it says what the declaration decides (the roles
 * behind a route, their readiness, the strategy) and names the switch as `not-asked`. Under
 * `explain --node` the node is asked (`apps deployment-traffic`), and a node that does not answer
 * is said as `unavailable` with its words, not left out.
 */
export async function explainedTrafficSwitching(input: {
  project: RepositoryReleaseProject;
  ask?: () => Promise<DeploymentTrafficRead>;
}): Promise<TrafficSwitchingExplanation | undefined> {
  const explain = input.project.processSupervisor.explainTrafficSwitching;
  if (explain === undefined || !hasRoutedSystemdRoles(input.project)) return undefined;
  if (input.ask === undefined) return explain(input.project);
  return explain(input.project, await nodeTraffic(input.project, input.ask));
}

async function nodeTraffic(
  project: RepositoryReleaseProject,
  ask: () => Promise<DeploymentTrafficRead>,
): Promise<NodeTrafficAnswer> {
  try {
    const read = await ask();
    const asked = deploymentIdentityOf(project);
    const answered = read.identity;
    if (
      answered.projectId !== asked.projectId ||
      answered.deploymentId !== asked.deploymentId ||
      answered.environment !== asked.environment
    )
      return {
        status: 'unavailable',
        reason: 'node-unanswered',
        detail: `the node answered the traffic of ${answered.projectId}/${answered.deploymentId}/${answered.environment}, not of ${asked.projectId}/${asked.deploymentId}/${asked.environment}`,
      };
    return { status: 'answered', read };
  } catch (error) {
    return {
      status: 'unavailable',
      reason: 'node-unanswered',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}
