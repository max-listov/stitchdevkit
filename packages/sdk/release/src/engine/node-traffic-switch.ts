import path from 'node:path';
import type { ReleaseProject } from '../contract/project.ts';
import { readTrafficSwitchNodePolicy } from '../traffic-switch/node-install.ts';

/**
 * Resolves the node's declared traffic-switch `listen` address from the settings beside
 * `nodeProfileFile` onto `project.nodeTrafficSwitchAddress`.
 *
 * Returns `project` unchanged when the address is already resolved, when the project does not use
 * systemd, when no `nodeProfileFile` was supplied (workstations and isolated tests never read the
 * host's `/etc`), or when the node declares no switch. Refuses fail-closed when the
 * setting cannot be read.
 */
export async function withResolvedNodeTrafficSwitchAddress<
  Project extends ReleaseProject,
>(project: Project, nodeProfileFile?: string | undefined): Promise<Project> {
  if (project.nodeTrafficSwitchAddress !== undefined) return project;
  if (!nodeProfileFile) return project;
  if (project.processSupervisor.runtimeBindings?.kind !== 'systemd') return project;
  const policy = readTrafficSwitchNodePolicy(path.dirname(nodeProfileFile));
  return policy ? { ...project, nodeTrafficSwitchAddress: policy.listen } : project;
}
