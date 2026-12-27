import type { Actor } from '../../../../src/actor.ts';
import type {
  AppsControlSurface,
  AppsControlTarget,
} from '../../apps-control/contract.ts';
import { auditedAppsControl } from '../../apps-control/journal.ts';
import { measureFilesystemCapacity } from '../../release/capacity.ts';
import { measureReleaseHeadroom } from '../../release/headroom.ts';
import {
  computeDevStandState,
  inspectNodeActiveRuns,
  measureStandActivity,
  standRuns,
} from './activity.ts';
import { type TreeProbes, verifyRegularFileInsideRoot } from './anchored-walk.ts';
import {
  activePinOf,
  type DevStandParkOutcome,
  DevStandParkOutcomeSchema,
  type DevStandParkRecord,
  type DevStandWakeOutcome,
  DevStandWakeOutcomeSchema,
  type NodeDevStandDeclaration,
  type NodeDevStandsConfig,
  resolveWakeDeclaration,
} from './contract.ts';
import { DevStandError } from './errors.ts';
import {
  discoverNodeDevStands,
  isStandPermanent,
  mutateDevStandsState,
  readDevStandsState,
  resolveDevStandsStateRoot,
  withDevStandLock,
} from './policy-store.ts';
import {
  assertRecoverablePathsSafeOnDisk,
  measureStandReclaimableBytes,
  removeParkingLeftovers,
  removeRecoverablePaths,
} from './recoverable-paths.ts';
import {
  observeStandRoles,
  type RoleControlOptions,
  startStandRoles,
  stopStandRoles,
  verifyStandReadinessAndRoutes,
} from './role-control.ts';
import { processesInTree, refuseProcessesInTree } from './tree-processes.ts';
import { runDeclaredWakeCommand } from './wake-command.ts';

function requireInstalledStand(
  config: NodeDevStandsConfig,
  standId: string,
): { config: NodeDevStandsConfig; stand: NodeDevStandDeclaration } {
  const stand = config.stands.find((entry) => entry.id === standId);
  if (!stand) {
    throw new DevStandError(
      'stand-not-found',
      `dev stand "${standId}" is not installed on this node`,
    );
  }
  return { config, stand };
}

/**
 * Parks a declared dev stand in one locked operation:
 * checks permanent/pin/active-run guards, stops roles and confirms quiescence before touching
 * any file, re-checks active runs, safely removes declared recoverable paths, measures real
 * statfs disk delta and records `'cold'`.
 */
export async function parkDevStand(input: {
  standId: string;
  profileFile?: string;
  stateRoot?: string;
  now?: () => Date;
  cgroupRoot?: string;
  ownCgroup?: string | null;
  systemdUnitDir?: string | null;
  roleOptions?: RoleControlOptions;
  /** Where processes are read (`/proc`); a test names its own. */
  procRoot?: string;
  /** Optional probes for tree/mount inspection during pre-check and deletion. */
  treeProbes?: TreeProbes;
  /** Who asks: the node CLI by default; DevKit's own sweep says `auto-park`. */
  surface?: AppsControlSurface;
  actor?: Actor;
}): Promise<DevStandParkOutcome> {
  const discovered = await discoverNodeDevStands(input.profileFile, {
    systemdUnitDir: input.systemdUnitDir,
  });
  const { config, stand } = requireInstalledStand(discovered, input.standId);
  const stateRoot = await resolveDevStandsStateRoot(input);
  const now = () => (input.now ?? (() => new Date()))();

  return auditedAppsControl(
    standControl(stateRoot, 'stop', stand, input),
    () => parkLocked(),
    (outcome) => ({
      outcome: 'ok',
      detail: `parked; freed ${outcome.park.freedBytes} bytes`,
    }),
  );
  function parkLocked() {
    return withDevStandLock(stateRoot, stand.id, async () => {
      if (isStandPermanent(config, stand)) {
        throw new DevStandError(
          'stand-permanent',
          `dev stand "${stand.id}" is protected as a permanent service and cannot be parked`,
        );
      }
      const storedState = await readDevStandsState(stateRoot);
      const existing = storedState.stands[stand.id];
      const nowDate = now();
      const pin = activePinOf(existing, nowDate.getTime());
      if (pin !== null) {
        throw new DevStandError(
          'stand-pinned',
          `dev stand "${stand.id}" is pinned until ${pin.until} (${pin.reason})`,
        );
      }
      const runsBefore = await inspectNodeActiveRuns({
        stateRoot,
        ...(input.profileFile ? { profileFile: input.profileFile } : {}),
        ...(input.cgroupRoot ? { cgroupRoot: input.cgroupRoot } : {}),
        ...(input.ownCgroup !== undefined ? { ownCgroup: input.ownCgroup } : {}),
      });
      if (runsBefore.status === 'unavailable') {
        throw new DevStandError(
          'activity-unavailable',
          `active run admission state is unavailable (${runsBefore.reason}); parking refused fail-closed`,
        );
      }
      const standRunsBefore = await standRuns(stand, runsBefore, true);
      if (standRunsBefore.count > 0) {
        throw new DevStandError(
          'stand-active-run',
          `${standRunsBefore.count} active run(s) work in the stand's tree; parking refused`,
        );
      }
      await assertRecoverablePathsSafeOnDisk(
        stand.projectRoot,
        stand.recoverablePaths,
        input.treeProbes,
      );
      refuseProcessesInTree(
        stand.projectRoot,
        await processesInTree({
          root: stand.projectRoot,
          excludedUnits: new Set(stand.roles.map((role) => role.unit)),
          excludedPids: new Set(
            (await observeStandRoles(stand, input.roleOptions)).flatMap((role) =>
              role.pid === null ? [] : [role.pid],
            ),
          ),
          ...(input.procRoot ? { procRoot: input.procRoot } : {}),
        }),
      );
      await stopStandRoles(stand, input.roleOptions);
      const runsAfterStop = await inspectNodeActiveRuns({
        stateRoot,
        ...(input.profileFile ? { profileFile: input.profileFile } : {}),
        ...(input.cgroupRoot ? { cgroupRoot: input.cgroupRoot } : {}),
        ...(input.ownCgroup !== undefined ? { ownCgroup: input.ownCgroup } : {}),
      });
      if (runsAfterStop.status === 'unavailable') {
        throw new DevStandError(
          'activity-unavailable',
          `active run admission state became unavailable (${runsAfterStop.reason}) before deletion`,
        );
      }
      const standRunsAfterStop = await standRuns(stand, runsAfterStop, true);
      if (standRunsAfterStop.count > 0) {
        throw new DevStandError(
          'stand-active-run',
          `an active run appeared in the stand's tree (${standRunsAfterStop.count}) before deletion`,
        );
      }
      /* The roles are stopped: nothing may work in the tree any more, theirs included. */
      refuseProcessesInTree(
        stand.projectRoot,
        await processesInTree({
          root: stand.projectRoot,
          ...(input.procRoot ? { procRoot: input.procRoot } : {}),
        }),
      );
      const dfBefore = await measureFilesystemCapacity(stand.projectRoot);
      const { removedPaths, removedDirectoryBytes } = await removeRecoverablePaths(
        stand.projectRoot,
        stand.recoverablePaths,
        { stateRoot, ...input.treeProbes },
      );
      const dfAfter = await measureFilesystemCapacity(stand.projectRoot);
      const completedAt = now().toISOString();
      const park: DevStandParkRecord = {
        at: completedAt,
        dfBeforeFreeBytes: dfBefore.freeBytes,
        dfAfterFreeBytes: dfAfter.freeBytes,
        freedBytes: Math.max(0, dfAfter.freeBytes - dfBefore.freeBytes),
        removedDirectoryBytes,
      };
      await mutateDevStandsState(stateRoot, (state) => {
        const prior = state.stands[stand.id];
        state.stands[stand.id] = {
          state: 'cold',
          since: completedAt,
          pin: prior?.pin ?? null,
          extendedUntil: null,
          lastPark: park,
          lastWake: prior?.lastWake ?? null,
        };
      });
      return DevStandParkOutcomeSchema.parse({
        schema: 'dev-stand-park-outcome/v1',
        standId: stand.id,
        state: 'cold',
        since: completedAt,
        removedPaths,
        park,
      });
    });
  }
}

/** The journal request of a park or wake: the stand, its roles and their units. */
function standControl(
  stateRoot: string,
  action: 'start' | 'stop',
  stand: { id: string; roles: readonly { id: string; unit: string }[] },
  input: { surface?: AppsControlSurface; actor?: Actor },
) {
  const target: AppsControlTarget = {
    kind: 'dev-stand',
    id: stand.id,
    roles: stand.roles.map((role) => role.id),
    units: stand.roles.map((role) => role.unit),
  };
  return {
    stateRoot,
    action,
    surface: input.surface ?? 'node-dev-stand',
    target,
    ...(input.actor ? { actor: input.actor } : {}),
  };
}

/**
 * Wakes a declared dev stand in one locked operation:
 * checks disk & memory headroom BEFORE any write, verifies the lockfile exists as a regular
 * non-symlink file inside the project root, runs install & optional build, starts declared roles,
 * verifies readiness AND external URLs, and only then records `'hot'`.
 */
export async function wakeDevStand(input: {
  standId: string;
  profileFile?: string;
  stateRoot?: string;
  now?: () => Date;
  measureHeadroom?: typeof measureReleaseHeadroom;
  systemdUnitDir?: string | null;
  roleOptions?: RoleControlOptions;
  /** Who asks: the node CLI by default. */
  surface?: AppsControlSurface;
  actor?: Actor;
}): Promise<DevStandWakeOutcome> {
  const discovered = await discoverNodeDevStands(input.profileFile, {
    systemdUnitDir: input.systemdUnitDir,
  });
  const { stand } = requireInstalledStand(discovered, input.standId);
  const stateRoot = await resolveDevStandsStateRoot(input);
  const now = () => (input.now ?? (() => new Date()))();
  const wake = resolveWakeDeclaration(stand);

  return auditedAppsControl(
    standControl(stateRoot, 'start', stand, input),
    () => wakeLocked(),
    () => ({ outcome: 'ok', detail: 'woke' }),
  );
  function wakeLocked() {
    return withDevStandLock(stateRoot, stand.id, async () => {
      await readDevStandsState(stateRoot);
      const headroom = await (input.measureHeadroom ?? measureReleaseHeadroom)(
        stand.projectRoot,
      );
      if (
        headroom.freeDiskBytes < wake.requiredDiskBytes ||
        headroom.availableMemoryBytes < wake.requiredMemoryBytes
      ) {
        throw new DevStandError(
          'insufficient-headroom',
          `insufficient headroom to wake "${stand.id}": disk ${headroom.freeDiskBytes}/${wake.requiredDiskBytes} B, memory ${headroom.availableMemoryBytes}/${wake.requiredMemoryBytes} B`,
        );
      }
      await verifyRegularFileInsideRoot(stand.projectRoot, wake.lockfile);
      await runDeclaredWakeCommand({
        label: 'install',
        argv: wake.install,
        cwd: stand.projectRoot,
        timeoutMs: wake.commandTimeoutMs,
      });
      if (wake.build) {
        await runDeclaredWakeCommand({
          label: 'build',
          argv: wake.build,
          cwd: stand.projectRoot,
          timeoutMs: wake.commandTimeoutMs,
        });
      }
      await startStandRoles(stand, input.roleOptions);
      const verifiedUrls = await verifyStandReadinessAndRoutes({
        readinessUrls: wake.readinessUrls,
        externalUrls: wake.externalUrls,
        timeoutMs: wake.probeTimeoutMs,
        intervalMs: wake.probeIntervalMs,
      });
      const completedAt = now().toISOString();
      const wakeRecord = { at: completedAt, verifiedUrls };
      await mutateDevStandsState(stateRoot, (state) => {
        const prior = state.stands[stand.id];
        state.stands[stand.id] = {
          state: 'hot',
          since: completedAt,
          pin: prior?.pin ?? null,
          extendedUntil: prior?.extendedUntil ?? null,
          lastPark: prior?.lastPark ?? null,
          lastWake: wakeRecord,
        };
      });
      return DevStandWakeOutcomeSchema.parse({
        schema: 'dev-stand-wake-outcome/v1',
        standId: stand.id,
        state: 'hot',
        since: completedAt,
        wake: wakeRecord,
      });
    });
  }
}

interface SweepStandAction {
  standId: string;
  action:
    | 'skipped-permanent'
    | 'skipped-pinned'
    | 'skipped-unknown'
    | 'already-cold'
    | 'hot'
    | 'marked-idle'
    | 'parked'
    | 'park-refused';
  detail?: string;
  park?: DevStandParkRecord;
}

/**
 * A cold stand is never parked again, so what a killed park left behind in it is removed here,
 * under the stand's lock: its roles are stopped and its recoverable trees are gone, and the
 * renamed trees are all that still holds its disk.
 */
async function sweepColdStand(
  stateRoot: string,
  stand: NodeDevStandDeclaration,
  treeProbes?: TreeProbes,
): Promise<SweepStandAction> {
  try {
    const removedBytes = await withDevStandLock(stateRoot, stand.id, () =>
      removeParkingLeftovers(stand.projectRoot, stand.recoverablePaths, {
        stateRoot,
        ...treeProbes,
      }),
    );
    return {
      standId: stand.id,
      action: 'already-cold',
      ...(removedBytes > 0
        ? { detail: `removed ${removedBytes} bytes an interrupted park left behind` }
        : {}),
    };
  } catch (error) {
    if (!(error instanceof DevStandError)) throw error;
    return { standId: stand.id, action: 'already-cold', detail: error.code };
  }
}

/** Evaluates every installed dev stand on this node and auto-parks idle stands when enabled. */
export async function sweepIdleDevStands(
  input: {
    profileFile?: string;
    stateRoot?: string;
    now?: () => Date;
    cgroupRoot?: string;
    ownCgroup?: string | null;
    systemdUnitDir?: string | null;
    roleOptions?: RoleControlOptions;
    /** Where processes are read (`/proc`); a test names its own. */
    procRoot?: string;
    /** Optional probes for tree/mount inspection during parking and leftover cleanup. */
    treeProbes?: TreeProbes;
  } = {},
): Promise<{
  policyConfigured: boolean;
  autoParkEnabled: boolean;
  actions: SweepStandAction[];
}> {
  const config = await discoverNodeDevStands(input.profileFile, {
    systemdUnitDir: input.systemdUnitDir,
  });
  const policyConfigured = config.stands.length > 0 || config.parkingPolicyConfigured;
  if (config.stands.length === 0) {
    return {
      policyConfigured,
      autoParkEnabled: config.autoPark.enabled,
      actions: [],
    };
  }
  const stateRoot = await resolveDevStandsStateRoot(input);
  const storedState = await readDevStandsState(stateRoot);
  const nowDate = (input.now ?? (() => new Date()))();
  const actions: SweepStandAction[] = [];

  for (const stand of config.stands) {
    if (isStandPermanent(config, stand)) {
      actions.push({ standId: stand.id, action: 'skipped-permanent' });
      continue;
    }
    const roles = await observeStandRoles(stand, input.roleOptions);
    let existingCount: number | null = null;
    let recoverableMeasureError: string | null = null;
    try {
      const measured = await measureStandReclaimableBytes(
        stand.projectRoot,
        stand.recoverablePaths,
      );
      existingCount = measured.existingCount;
    } catch (error) {
      existingCount = null;
      recoverableMeasureError =
        error instanceof DevStandError ? error.code : 'recoverable-measurement-failed';
    }
    const activity = await measureStandActivity({
      stand,
      stateRoot,
      ...(input.profileFile ? { profileFile: input.profileFile } : {}),
      ...(input.cgroupRoot ? { cgroupRoot: input.cgroupRoot } : {}),
      ...(input.ownCgroup !== undefined ? { ownCgroup: input.ownCgroup } : {}),
    });
    const computed = computeDevStandState({
      stand,
      stored: storedState.stands[stand.id],
      roles,
      recoverableExistingCount: existingCount,
      activity,
      defaultIdleAfterSeconds: config.autoPark.defaultIdleAfterSeconds,
      now: nowDate,
    });
    if (computed.state === 'pinned') {
      actions.push({ standId: stand.id, action: 'skipped-pinned' });
    } else if (computed.state === 'cold') {
      actions.push(await sweepColdStand(stateRoot, stand, input.treeProbes));
    } else if (computed.state === 'unknown') {
      const detail = activity.reason ?? recoverableMeasureError;
      actions.push({
        standId: stand.id,
        action: 'skipped-unknown',
        ...(detail ? { detail } : {}),
      });
    } else if (computed.state === 'hot') {
      actions.push({ standId: stand.id, action: 'hot' });
    } else if (!config.autoPark.enabled) {
      await mutateDevStandsState(stateRoot, (state) => {
        const prior = state.stands[stand.id];
        state.stands[stand.id] = {
          state: 'idle',
          since: computed.since,
          pin: prior?.pin ?? null,
          extendedUntil: prior?.extendedUntil ?? null,
          lastPark: prior?.lastPark ?? null,
          lastWake: prior?.lastWake ?? null,
        };
      });
      actions.push({ standId: stand.id, action: 'marked-idle' });
    } else {
      try {
        const outcome = await parkDevStand({
          standId: stand.id,
          ...(input.profileFile ? { profileFile: input.profileFile } : {}),
          stateRoot,
          ...(input.now ? { now: input.now } : {}),
          ...(input.cgroupRoot ? { cgroupRoot: input.cgroupRoot } : {}),
          ...(input.ownCgroup !== undefined ? { ownCgroup: input.ownCgroup } : {}),
          ...(input.systemdUnitDir !== undefined
            ? { systemdUnitDir: input.systemdUnitDir }
            : {}),
          ...(input.roleOptions ? { roleOptions: input.roleOptions } : {}),
          ...(input.procRoot ? { procRoot: input.procRoot } : {}),
          ...(input.treeProbes ? { treeProbes: input.treeProbes } : {}),
          /* DevKit parks on its own: no person or agent asked. */
          surface: 'auto-park',
          actor: { kind: 'unknown' },
        });
        actions.push({ standId: stand.id, action: 'parked', park: outcome.park });
      } catch (error) {
        actions.push({
          standId: stand.id,
          action: 'park-refused',
          detail: error instanceof DevStandError ? error.code : String(error),
        });
      }
    }
  }
  return {
    policyConfigured,
    autoParkEnabled: config.autoPark.enabled,
    actions,
  };
}
