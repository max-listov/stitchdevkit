import { readTrafficSwitchNodePolicy } from '../../traffic-switch/node-install.ts';
import { trafficSwitchNodeLayout } from '../../traffic-switch/node-layout.ts';
import { readNodeRouteRegistry } from './registry.ts';
import type { SwitchedRouteEvidence } from './routing.ts';

/**
 * The routes this node installed and the address of the traffic switch it declares, read for a
 * routing inventory; absent on a node that declares no switch.
 */
export async function readSwitchedRouteEvidence(
  stateRoot: string,
  settingsDirectory: string = trafficSwitchNodeLayout().settingsDirectory,
): Promise<SwitchedRouteEvidence | undefined> {
  const policy = readTrafficSwitchNodePolicy(settingsDirectory);
  if (policy === null) return undefined;
  const registry = await readNodeRouteRegistry(stateRoot);
  return { listen: policy.listen, installed: registry.routes };
}
