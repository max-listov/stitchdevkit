import { temporaryRoots } from '../../../../../test/fixtures/temp-root.ts';
import { inspectTrafficSwitchNode } from '../../src/traffic-switch/node-inspect.ts';
import { trafficSwitchNodeLayout } from '../../src/traffic-switch/node-layout.ts';
import type { TrafficSwitchNodeReport } from '../../src/traffic-switch/node-report.ts';

const roots = temporaryRoots();

/**
 * What `apps doctor` reads about the traffic switch on a node that declares none, inspected for
 * real under a root of the run's own: a doctor test passes it, so the answer never depends on
 * whether the machine running the test declares a switch.
 */
export async function undeclaredTrafficSwitch(): Promise<TrafficSwitchNodeReport> {
  const targetRoot = await roots('undeclared-traffic-switch-');
  return await inspectTrafficSwitchNode({
    layout: trafficSwitchNodeLayout({ targetRoot }),
    devkitVersion: 'test',
  });
}
