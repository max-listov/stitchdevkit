import path from 'node:path';
import { nodeTargetRoot } from '../../../src/node-target-root.ts';
import { readNodePlaneManifest } from '../node/read/plane-manifest.ts';
import { readNodeEngineFreshness } from '../node/update/engine-freshness.ts';
import { type HostAppsSnapshot, HostAppsSnapshotSchema } from './contract.ts';
import { withSystemdDevStandsObservation } from './dev-stand-observation.ts';
import type { HostAppsDriver } from './driver-contract.ts';
import { createHostAppsOperator } from './operator.ts';
import { createPm2HostAppsOperator } from './pm2/adapter.ts';
import { createBoundedPm2Controller } from './pm2/control.ts';
import { createBoundedPm2Observer } from './pm2/observer.ts';
import { hostAppsAdapters, readHostAppsProfile } from './profile.ts';
import { pm2ProfileBypassesCatalog } from './profile-adoption.ts';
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
): Omit<Operator, 'snapshot'> & {
  snapshot(options?: HostAppsReadOptions): Promise<HostAppsSnapshot>;
} {
  return {
    ...operator,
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

function withCatalogProfileHealth<
  Operator extends { snapshot(options?: HostAppsReadOptions): Promise<HostAppsSnapshot> },
>(
  operator: Operator,
  profile: Awaited<ReturnType<typeof readHostAppsProfile>>,
): Operator {
  return {
    ...operator,
    async snapshot(options: HostAppsReadOptions = {}) {
      const snapshot = await operator.snapshot(options);
      if (!(await pm2ProfileBypassesCatalog(profile))) return snapshot;
      return HostAppsSnapshotSchema.parse({
        ...snapshot,
        outcome: 'degraded',
        errors: [
          ...snapshot.errors,
          { deployment: profile.nodeId, outcome: 'catalog-bypassed' },
        ],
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
  const adapters = hostAppsAdapters(profile);
  const effectivePlatform = input.platform ?? process.platform;
  const observeSystemdDevStands =
    effectivePlatform === 'linux' && adapters.includes('systemd');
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

  if (profile.mode === 'pm2') {
    const pm2Operator = createPm2HostAppsOperator({ profile });
    const observed =
      devStandObservationOptions !== null
        ? withHostAppsCpuWarmup(
            withSystemdDevStandsObservation(pm2Operator, devStandObservationOptions),
          )
        : pm2Operator;
    return withInstalledNodePlane(withCatalogProfileHealth(observed, profile), {
      stateRoot: profile.stateRoot,
      ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
    });
  }
  /*
   * A node that supervises with systemd may still host deployments under PM2. It
   * observes them through a bounded, catalog-authorized adapter — one declared
   * process name at a time — rather than discovering whatever PM2 happens to
   * run, because discovery is not desired state.
   */
  const pm2Options = {
    ...(profile.pm2Command ? { pm2Command: profile.pm2Command } : {}),
    ...(profile.observedScopes?.pm2 ? { scopes: profile.observedScopes.pm2 } : {}),
  };
  const systemdOperator = createHostAppsOperator({
    catalogFile: path.join(profile.stateRoot, 'catalog.json'),
    ...(input.systemdDriver !== undefined ? { driver: input.systemdDriver } : {}),
    ...(adapters.includes('pm2')
      ? {
          pm2Observer: createBoundedPm2Observer({
            ...pm2Options,
            ...(profile.observedScopes?.pm2
              ? { scopes: profile.observedScopes.pm2 }
              : {}),
          }),
          pm2Controller: createBoundedPm2Controller(pm2Options),
        }
      : {}),
  });
  const observed =
    devStandObservationOptions !== null
      ? withSystemdDevStandsObservation(systemdOperator, devStandObservationOptions)
      : systemdOperator;
  return withInstalledNodePlane(withHostAppsCpuWarmup(observed), {
    stateRoot: profile.stateRoot,
    ...(input.targetRoot ? { targetRoot: input.targetRoot } : {}),
  });
}
