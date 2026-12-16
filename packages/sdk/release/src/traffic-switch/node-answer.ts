import { hostAppsPlatformPaths } from '../host-apps/paths.ts';
import { readNodeDevBuildActive } from '../node/update/dev-build.ts';
import { trafficSwitchClient } from './client.ts';
import { readTrafficSwitchNodePolicy } from './node-install.ts';
import {
  TRAFFIC_SWITCH_POLICY_SCHEMA,
  type TrafficSwitchNodeLayout,
  trafficSwitchNodeLayout,
} from './node-layout.ts';

/**
 * What to do on a node whose switch a release needs and does not find. `devBuild` is whether the
 * node runs a working-tree dev build: `null` when that is unknown because its dev-build record
 * cannot be read, which names both ways in rather than guessing the signed one.
 */
export function trafficSwitchInstallAction(
  layout: TrafficSwitchNodeLayout = trafficSwitchNodeLayout(),
  options: { readonly devBuild?: boolean | null } = {},
): string {
  const declare = `declare ${layout.policyFile} (schema ${TRAFFIC_SWITCH_POLICY_SCHEMA})`;
  const devDeliver =
    '`bun run dev:deliver --local --confirm` (or `--ssh <alias> [--allow-production] --confirm`) from the StitchDevKit working tree';
  if (options.devBuild === null) {
    return `${declare} and install the switch the way this node takes DevKit: \`devkit update\` on a signed release, ${devDeliver} on a dev build; which one this node runs is unknown because its dev-build record cannot be read (\`devkit status\` names it)`;
  }
  if (options.devBuild === true) {
    return `${declare} and run ${devDeliver}, which installs the switch from the same tree while this node runs a dev build (\`devkit update\` is held; restore a signed release with \`bun run dev:restore\`)`;
  }
  return `${declare} and run \`devkit update\`, which installs the switch from the release the node updates to`;
}

/**
 * The install action for the node this layout describes, read from the node itself: a dev build
 * is told to deliver from the tree, a signed release to update, an unreadable record both.
 */
export async function nodeTrafficSwitchInstallAction(
  layout: TrafficSwitchNodeLayout = trafficSwitchNodeLayout(),
): Promise<string> {
  let devBuild: boolean | null;
  try {
    devBuild = await readNodeDevBuildActive(
      hostAppsPlatformPaths({ targetRoot: layout.targetRoot ?? '/' }),
    );
  } catch {
    // tolerates: an unreadable library slot; the advice then names both ways in instead of one.
    devBuild = null;
  }
  return trafficSwitchInstallAction(layout, { devBuild });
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
