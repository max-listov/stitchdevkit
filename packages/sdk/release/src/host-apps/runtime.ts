import path from 'node:path';
import { nodeTargetRoot } from '../../../src/node-target-root.ts';
import { readNodePlaneManifest } from '../node/read/plane-manifest.ts';
import { readNodeEngineFreshness } from '../node/update/engine-freshness.ts';
import {
  inspectNodeRuntimes,
  type NodeRuntimesReport,
} from '../runtime/node-runtime-inventory.ts';
import { type HostAppsSnapshot, HostAppsSnapshotSchema } from './contract.ts';
import { withSystemdDevStandsObservation } from './dev-stand-observation.ts';
import type { HostAppsDriver } from './driver-contract.ts';
import { createHostAppsOperator } from './operator.ts';
import { readHostAppsProfile } from './profile.ts';
import { resolveHostAppsProfileFile } from './profile-location.ts';
import {
  type HostAppsReadOptions,
  type HostAppsSleep,
  waitForHostAppsRead,
} from './read-options.ts';

const SYSTEMD_CPU_SAMPLE_INTERVAL_MS = 250;
const PROFILE_RELATIVE_SUFFIX = '/etc/stitchdevkit/apps-profile.json';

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

function resolveDevStandSystemdUnitDir(input: {
  explicitProfileFile?: string;
  resolvedProfileFile: string;
  targetRoot?: string;
  systemdUnitDir?: string | null;
}): string | null {
  if (input.systemdUnitDir !== undefined) return input.systemdUnitDir;
  if (input.targetRoot !== undefined) {
    return path.join(path.resolve(input.targetRoot), 'etc/systemd/system');
  }
  if (input.explicitProfileFile === undefined) {
    return path.join(nodeTargetRoot({}), 'etc/systemd/system');
  }
  const normalized = path.resolve(input.resolvedProfileFile);
  if (normalized.endsWith(PROFILE_RELATIVE_SUFFIX)) {
    const impliedRoot =
      normalized.slice(0, -PROFILE_RELATIVE_SUFFIX.length) || path.posix.sep;
    return path.join(impliedRoot, 'etc/systemd/system');
  }
  return null;
}

function withInstalledNodePlane<
  Operator extends { snapshot(options?: HostAppsReadOptions): Promise<unknown> },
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
      return HostAppsSnapshotSchema.parse({
        ...HostAppsSnapshotSchema.parse(snapshot),
        nodePlane,
        engineFreshness,
      });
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
  } = {},
) {
  const resolvedProfileFile = await resolveHostAppsProfileFile(
    input.profileFile ? { profileFile: input.profileFile } : {},
  );
  const profile = await readHostAppsProfile({ profileFile: resolvedProfileFile });
  const effectivePlatform = input.platform ?? process.platform;
  const observeSystemdDevStands =
    effectivePlatform === 'linux' && profile.mode === 'systemd';
  const devStandObservationOptions = observeSystemdDevStands
    ? {
        profileFile: resolvedProfileFile,
        systemdUnitDir: resolveDevStandSystemdUnitDir({
          ...(input.profileFile !== undefined
            ? { explicitProfileFile: input.profileFile }
            : {}),
          resolvedProfileFile,
          ...(input.targetRoot !== undefined ? { targetRoot: input.targetRoot } : {}),
          ...(input.systemdUnitDir !== undefined
            ? { systemdUnitDir: input.systemdUnitDir }
            : {}),
        }),
        ...(input.systemdDriver !== undefined ? { driver: input.systemdDriver } : {}),
      }
    : null;

  const operator = createHostAppsOperator({
    catalogFile: path.join(profile.stateRoot, 'catalog.json'),
    ...(input.systemdDriver !== undefined ? { driver: input.systemdDriver } : {}),
  });
  const observed =
    devStandObservationOptions !== null
      ? withSystemdDevStandsObservation(operator, devStandObservationOptions)
      : operator;
  return withInstalledNodePlane(withHostAppsCpuWarmup(observed), {
    stateRoot: profile.stateRoot,
    ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
  });
}
