import { trafficSwitchClient } from './client.ts';
import { readTrafficSwitchNodePolicy } from './node-install.ts';
import {
  TRAFFIC_SWITCH_POLICY_SCHEMA,
  type TrafficSwitchNodeLayout,
  trafficSwitchNodeLayout,
} from './node-layout.ts';

/** What to do on a node whose switch a release needs and does not find. */
export function trafficSwitchInstallAction(
  layout: TrafficSwitchNodeLayout = trafficSwitchNodeLayout(),
): string {
  return `declare ${layout.policyFile} (schema ${TRAFFIC_SWITCH_POLICY_SCHEMA}) and run \`devkit update\`, which installs the switch from the release the node updates to`;
}

/** What the node says of its traffic switch: none declared, one answering, or one that is silent. */
export type NodeTrafficSwitchAnswer =
  | { status: 'undeclared' }
  | {
      status: 'answering';
      listen: string;
      version: string;
      /** The names of the services the switch holds. */
      services: readonly string[];
    }
  | { status: 'silent'; detail: string };

/**
 * The node's own switch, read from its declaration and asked on its control socket: what a release
 * asks before it moves traffic, what `first-host` and `explain` say of the node.
 */
export async function observeNodeTrafficSwitch(
  layout: TrafficSwitchNodeLayout = trafficSwitchNodeLayout(),
): Promise<NodeTrafficSwitchAnswer> {
  if ((await readTrafficSwitchNodePolicy(layout.policyFile)) === null)
    return { status: 'undeclared' };
  try {
    const status = await trafficSwitchClient({
      socketPath: layout.controlSocket,
    }).status();
    return {
      status: 'answering',
      listen: status.listen,
      version: status.version,
      services: status.services.map((one) => one.name),
    };
  } catch (error) {
    return {
      status: 'silent',
      detail: `${layout.controlSocket}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
