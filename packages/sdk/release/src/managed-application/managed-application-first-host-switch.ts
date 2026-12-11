import { hasRoutedSystemdRoles } from '../adapters/systemd-switch-roles.ts';
import {
  type NodeTrafficSwitchAnswer,
  observeNodeTrafficSwitch,
  trafficSwitchInstallAction,
} from '../traffic-switch/node-answer.ts';
import { trafficSwitchNodeLayout } from '../traffic-switch/node-layout.ts';
import type { ManagedApplicationRelease } from './managed-application-release.ts';

/** One readiness check, in the shape the first-host report carries. */
export interface FirstHostTrafficSwitchCheck {
  id: 'traffic-switch';
  status: 'ready' | 'missing' | 'conflicting';
  detail: string;
  remediation: string | null;
}

/**
 * Whether the node can serve the application's routes as its release asks: a routed systemd
 * application released without interruption needs the node's traffic switch, and a declared
 * switch that does not answer is a conflict whatever the strategy, because every route of the
 * node goes through it.
 */
export async function trafficSwitchCheck(
  release: ManagedApplicationRelease,
  observe: () => Promise<NodeTrafficSwitchAnswer> = observeNodeTrafficSwitch,
  targetRoot?: string,
): Promise<FirstHostTrafficSwitchCheck | null> {
  if (
    !release.project.processSupervisor.routeUpstreams ||
    !hasRoutedSystemdRoles(release.project)
  )
    return null;
  const zeroDowntime =
    release.project.processActivation?.targetBindingStrategy === 'zero-downtime';
  const observed = await observe();
  const id = 'traffic-switch';
  if (observed.status === 'answering')
    return {
      id,
      status: 'ready',
      detail: `The node's traffic switch answers and listens on ${observed.listen}; the routes go through it`,
      remediation: null,
    };
  if (observed.status === 'silent')
    return {
      id,
      status: 'conflicting',
      detail: `The node declares a traffic switch that does not answer (${observed.detail})`,
      remediation:
        'Run `devkit update` to install and start the switch the node declares, or remove its declaration',
    };
  return zeroDowntime
    ? {
        id,
        status: 'missing',
        detail:
          'A zero-downtime release moves the routes through the node traffic switch, and this node declares none',
        remediation: trafficSwitchInstallAction(
          targetRoot === undefined ? undefined : trafficSwitchNodeLayout({ targetRoot }),
        ),
      }
    : {
        id,
        status: 'ready',
        detail:
          'This node declares no traffic switch; its routes go straight to the processes and a release restarts them',
        remediation: null,
      };
}
