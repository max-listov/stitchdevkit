import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { TemporaryRoot } from '../../../../../test/fixtures/temp-root.ts';
import type { TrafficSwitchStatus } from '../../src/traffic-switch/contract.ts';
import type { TrafficSwitchAsset } from '../../src/traffic-switch/node-install.ts';
import {
  renderTrafficSwitchControlSocketUnit,
  renderTrafficSwitchServiceUnit,
  renderTrafficSwitchSocketUnit,
  TRAFFIC_SWITCH_POLICY_SCHEMA,
  TrafficSwitchNodePolicySchema,
  trafficSwitchNodeLayout,
} from '../../src/traffic-switch/node-layout.ts';
import { TrafficSwitchInstallRefusal } from '../../src/traffic-switch/node-systemctl.ts';

/**
 * A node of the switch's installer without systemd: the declaration, the units it renders and the
 * installed binary under the run's scratch, a `systemctl` that records what it is asked, and a
 * control socket that answers as the switch running there would.
 */

/** A node that runs `installed` with the units this declaration renders, so a new binary is a reload. */
export async function installedStandInNode(
  roots: TemporaryRoot,
  installed: TrafficSwitchAsset,
) {
  const root = await roots('traffic-switch-stand-in-');
  const layout = trafficSwitchNodeLayout({ targetRoot: root, unit: 'devkit-switch' });
  const policy = TrafficSwitchNodePolicySchema.parse({
    schema: TRAFFIC_SWITCH_POLICY_SCHEMA,
    listen: '127.0.0.1:39255',
  });
  const files: Array<[string, string]> = [
    [layout.policyFile, JSON.stringify(policy)],
    [layout.socketUnitFile, renderTrafficSwitchSocketUnit(layout, policy)],
    [layout.controlSocketUnitFile, renderTrafficSwitchControlSocketUnit(layout, policy)],
    [layout.serviceUnitFile, renderTrafficSwitchServiceUnit(layout, policy)],
  ];
  for (const [file, text] of files) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  await mkdir(path.dirname(layout.binary), { recursive: true });
  const bytes = await readFile(installed.path);
  await writeFile(layout.binary, bytes);
  return { layout, installed: bytes };
}

/**
 * The node above with a declaration that renders other units, so the update is a restart, and a
 * control socket that answers as the switch of `version` (`running-now` unless named): a rollback
 * that restarts the service finds the previous version answering, as it would on a node, and an
 * update to `version` finds itself. `stop` takes the control socket away.
 */
export async function standInNodeWithChangedUnits(
  roots: TemporaryRoot,
  installed: TrafficSwitchAsset,
  version = 'running-now',
) {
  const node = await installedStandInNode(roots, installed);
  const before = await readFile(node.layout.socketUnitFile);
  await writeFile(
    node.layout.policyFile,
    JSON.stringify({ schema: TRAFFIC_SWITCH_POLICY_SCHEMA, listen: '127.0.0.1:39257' }),
  );
  const controlSocket = path.join(path.dirname(node.layout.policyFile), 'control.sock');
  const status: TrafficSwitchStatus = {
    schema: 'traffic-switch-status/v1',
    version,
    pid: 4242,
    startedAt: '2026-12-08T00:00:00.000Z',
    listen: '127.0.0.1:39255',
    stateUnreadable: null,
    services: [],
  };
  const server = Bun.serve({ unix: controlSocket, fetch: () => Response.json(status) });
  return {
    ...node,
    layout: { ...node.layout, controlSocket },
    socketUnit: before,
    stop: () => server.stop(true),
  };
}

/** The refusal `promise` ends with; anything else, or no refusal, fails the test. */
export async function refused(
  promise: Promise<unknown>,
): Promise<TrafficSwitchInstallRefusal> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof TrafficSwitchInstallRefusal) return error;
    throw error;
  }
  throw new Error('the update was expected to refuse');
}

/** A `systemctl` that fails the calls `fails` names, the nth time each is made, recording every call. */
export function systemctlFailing(fails: Record<string, number>) {
  const calls: string[] = [];
  const seen = new Map<string, number>();
  const systemctl = async (args: readonly string[]) => {
    const call = args.join(' ');
    calls.push(call);
    const count = (seen.get(call) ?? 0) + 1;
    seen.set(call, count);
    if (fails[call] === count)
      throw new TrafficSwitchInstallRefusal(
        'traffic-switch-systemctl-failed',
        `systemctl ${call} exited 1: stand-in failure`,
        'Read the unit journal',
      );
  };
  return { systemctl, calls };
}
