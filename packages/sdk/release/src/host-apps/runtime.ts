import path from 'node:path';
import { readNodePlaneManifest } from '../node/read/plane-manifest.ts';
import {
  asValidatedHostAppsSnapshot,
  markValidatedHostAppsSnapshot,
} from '../node/resident/validated-snapshots.ts';
import { readNodeEngineFreshness } from '../node/update/engine-freshness.ts';
import {
  inspectNodeRuntimes,
  type NodeRuntimesReport,
} from '../runtime/node-runtime-inventory.ts';
import type { LaunchctlRunner } from '../supervisor/launchd-managed-agent.ts';
import type { LaunchdProcessMetrics } from '../supervisor/launchd-managed-inspect.ts';
import { type HostAppsSnapshot, HostAppsSnapshotSchema } from './contract.ts';
import { withSystemdDevStandsObservation } from './dev-stand-observation.ts';
import type { HostAppsDriver } from './driver-contract.ts';
import { launchdAgentsDirectory, systemdUnitDirectory } from './job-directories.ts';
import { withLaunchdDevStandsObservation } from './launchd-dev-stand-observation.ts';
import { createHostAppsOperator } from './operator.ts';
import { readHostAppsProfile } from './profile.ts';
import { resolveHostAppsProfileFile } from './profile-location.ts';
import {
  type HostAppsReadOptions,
  type HostAppsSleep,
  waitForHostAppsRead,
} from './read-options.ts';

const SYSTEMD_CPU_SAMPLE_INTERVAL_MS = 250;

function needsCpuWarmup(snapshot: HostAppsSnapshot): boolean {
  return snapshot.rows.some(
    (row) => row.metricEvidence.cpuPercent.status === 'warming' && row.unit !== null,
  );
}

export function withHostAppsCpuWarmup<
  Operator extends { snapshot(options?: HostAppsReadOptions): Promise<HostAppsSnapshot> },
>(
  operator: Operator,
  input: { sleep?: HostAppsSleep; intervalMs?: number } = {},
): Operator {
  const intervalMs = input.intervalMs ?? SYSTEMD_CPU_SAMPLE_INTERVAL_MS;
  let warmed = false;
  return {
    ...operator,
    async snapshot(options: HostAppsReadOptions = {}) {
      const first = await operator.snapshot(options);
      if (warmed || !needsCpuWarmup(first)) return first;
      warmed = true;
      await (input.sleep ?? waitForHostAppsRead)(intervalMs, options.signal);
      options.signal?.throwIfAborted();
      return operator.snapshot(options);
    },
  };
}

function withInstalledNodePlane<
  Operator extends { snapshot(options?: HostAppsReadOptions): Promise<HostAppsSnapshot> },
>(
  operator: Operator,
  input: { stateRoot: string; targetRoot?: string },
): Omit<Operator, 'snapshot' | 'nodeRuntimes'> & {
  snapshot(options?: HostAppsReadOptions): Promise<HostAppsSnapshot>;
  nodeRuntimes(): Promise<NodeRuntimesReport>;
} {
  return {
    ...operator,
    nodeRuntimes: () => inspectNodeRuntimes(input.stateRoot),
    async snapshot(options: HostAppsReadOptions = {}) {
      const [snapshot, nodePlane, engineFreshness] = await Promise.all([
        operator.snapshot(options),
        readNodePlaneManifest(input.stateRoot),
        readNodeEngineFreshness(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
      ]);
      // The operator validated its snapshot; only the node facts added here are validated.
      const next: HostAppsSnapshot = {
        ...snapshot,
        nodePlane: HostAppsSnapshotSchema.shape.nodePlane.parse(nodePlane),
        engineFreshness:
          HostAppsSnapshotSchema.shape.engineFreshness.parse(engineFreshness),
      };
      return asValidatedHostAppsSnapshot(snapshot) !== null
        ? markValidatedHostAppsSnapshot(next)
        : next;
    },
  };
}

/**
 * The operator a node actually runs, composed from the profile on that node.
 *
 * `profileFile` names the profile explicitly. The installed command finds its
 * own and passes nothing; a caller installing into a host-shaped root — a test,
 * a staged node, a second root on one machine — says which one, because
 * "whatever the running executable sits next to" is not an answer available to
 * anyone but the installed executable.
 */
export async function createInstalledHostAppsOperator(
  input: {
    profileFile?: string;
    targetRoot?: string;
    platform?: NodeJS.Platform;
    systemdUnitDir?: string | null;
    systemdDriver?: HostAppsDriver;
    launchdAgentsDir?: string | null;
    launchdHomeDir?: string;
    launchdDomain?: string;
    launchdUid?: number;
    launchdRunLaunchctl?: LaunchctlRunner;
    launchdReadProcessMetrics?: (pid: number) => Promise<LaunchdProcessMetrics>;
  } = {},
) {
  const resolvedProfileFile = await resolveHostAppsProfileFile(
    input.profileFile ? { profileFile: input.profileFile } : {},
  );
  const profile = await readHostAppsProfile({ profileFile: resolvedProfileFile });
  const effectivePlatform = input.platform ?? process.platform;
  const observeSystemdDevStands =
    effectivePlatform === 'linux' && profile.mode === 'systemd';
  const observeLaunchdDevStands =
    effectivePlatform === 'darwin' && profile.mode === 'launchd';
  const devStandObservationOptions = observeSystemdDevStands
    ? {
        profileFile: resolvedProfileFile,
        systemdUnitDir: systemdUnitDirectory(input),
        ...(input.systemdDriver !== undefined ? { driver: input.systemdDriver } : {}),
      }
    : null;
  const launchdObservationOptions = observeLaunchdDevStands
    ? {
        launchdAgentsDir: launchdAgentsDirectory(input),
        ...(input.launchdDomain !== undefined ? { domain: input.launchdDomain } : {}),
        ...(input.launchdUid !== undefined ? { uid: input.launchdUid } : {}),
        ...(input.launchdRunLaunchctl !== undefined
          ? { runLaunchctl: input.launchdRunLaunchctl }
          : {}),
        ...(input.launchdReadProcessMetrics !== undefined
          ? { readProcessMetrics: input.launchdReadProcessMetrics }
          : {}),
      }
    : null;

  const catalogFile = path.join(profile.stateRoot, 'catalog.json');
  const operator = createHostAppsOperator({
    catalogFile,
    ...(input.systemdDriver !== undefined ? { driver: input.systemdDriver } : {}),
  });
  const observed =
    devStandObservationOptions !== null
      ? withSystemdDevStandsObservation(operator, {
          ...devStandObservationOptions,
          catalogFile,
          stateRoot: profile.stateRoot,
        })
      : launchdObservationOptions !== null
        ? withLaunchdDevStandsObservation(operator, {
            ...launchdObservationOptions,
            catalogFile,
            stateRoot: profile.stateRoot,
          })
        : operator;
  return withInstalledNodePlane(withHostAppsCpuWarmup(observed), {
    stateRoot: profile.stateRoot,
    ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
  });
}
