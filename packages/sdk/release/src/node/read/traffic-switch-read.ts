import path from 'node:path';
import { isMissing } from '../../../../src/index.ts';
import { installedRouteSurface } from '../../engine/stages/activation-route-surface.ts';
import { DEFAULT_HOST_APPS_CATALOG_FILE } from '../../host-apps/catalog.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import { inspectTrafficSwitchNode } from '../../traffic-switch/node-inspect.ts';
import type { TrafficSwitchNodeReport } from '../../traffic-switch/node-report.ts';
import { readExpectedSwitchServices } from '../../traffic-switch/node-services.ts';

/**
 * What the node says of its traffic switch, the one report `apps doctor` and the node read
 * service both answer with: the declaration, the installed binary and its version, the service as
 * systemd holds it, the switch's own answer, and every route the node installed to it with its
 * deployment's port, its standby port, where the switch sends it now and what still drains.
 *
 * The routes, the domain grants that may name an nginx `upstream` block for them, and nginx's
 * configuration are read from the node whose profile this process reads (`profileFile`); a node
 * without a profile reads the default state root and has no grants.
 */
export async function readNodeTrafficSwitch(
  input: { profileFile?: string } = {},
): Promise<TrafficSwitchNodeReport> {
  const profile = await readHostAppsProfile(
    input.profileFile ? { profileFile: input.profileFile } : {},
  ).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  const stateRoot = profile?.stateRoot ?? path.dirname(DEFAULT_HOST_APPS_CATALOG_FILE);
  const domainPolicies = profile?.routes?.domainPolicies;
  return inspectTrafficSwitchNode({
    expectedServices: (listen) =>
      readExpectedSwitchServices({
        stateRoot,
        listen,
        ...(domainPolicies ? { domainPolicies } : {}),
      }),
    effectiveNginx: async () =>
      (await installedRouteSurface(input.profileFile)).driver.effectiveConfig(),
  });
}
