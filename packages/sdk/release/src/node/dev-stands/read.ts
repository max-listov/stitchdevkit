import {
  computeDevStandState,
  inspectNodeActiveRuns,
  measureStandActivity,
  type StandSourceScanResult,
  scanStandSources,
  standSourceScanKey,
} from './activity.ts';
import {
  activePinOf,
  type DevStandStatusView,
  type NodeDevStandsReadResult,
  NodeDevStandsReadResultSchema,
} from './contract.ts';
import {
  discoverNodeDevStands,
  isStandPermanent,
  readDevStandsState,
  resolveDevStandsStateRoot,
} from './policy-store.ts';
import type { DevStandsReadCache } from './read-cache.ts';
import {
  inspectStandRecoverablePresence,
  measureStandReclaimableBytes,
} from './recoverable-paths.ts';
import { observeRolesOfStands, type RoleControlOptions } from './role-control.ts';

/**
 * Read-only observation of all `devkit dev` stands installed on this node.
 * Discovers stands from `[X-StitchDevKit-DevStand]` units and reads optional parking policy from
 * the setting `stand-parking`. Fails closed when the setting `stand-parking`, unit lifecycle metadata,
 * or `state.json` is malformed or unreadable.
 */
export async function readNodeDevStands(
  input: {
    profileFile?: string;
    stateRoot?: string;
    now?: () => Date;
    cgroupRoot?: string;
    ownCgroup?: string | null;
    cache?: DevStandsReadCache;
    /** Walk every recoverable path for its bytes when no cache keeps them: tens of seconds on a node with many stands. */
    measureSizes?: boolean;
    roleOptions?: RoleControlOptions;
    systemdUnitDir?: string | null;
  } = {},
): Promise<NodeDevStandsReadResult> {
  const nowDate = (input.now ?? (() => new Date()))();
  const observedAt = nowDate.toISOString();
  const config = await discoverNodeDevStands(input.profileFile, {
    systemdUnitDir: input.systemdUnitDir,
  });
  const policyConfigured = config.stands.length > 0 || config.parkingPolicyConfigured;
  if (config.stands.length === 0) {
    return NodeDevStandsReadResultSchema.parse({
      schema: 'node-dev-stands-read/v1',
      policyConfigured,
      autoParkEnabled: config.autoPark.enabled,
      observedAt,
      stands: [],
    });
  }
  const stateRoot = await resolveDevStandsStateRoot(input);
  const storedState = await readDevStandsState(stateRoot);
  const sharedRoleOptions: RoleControlOptions = { ...input.roleOptions };
  const activeRuns = await inspectNodeActiveRuns({
    stateRoot,
    ...(input.profileFile ? { profileFile: input.profileFile } : {}),
    ...(input.cgroupRoot ? { cgroupRoot: input.cgroupRoot } : {}),
    ...(input.ownCgroup !== undefined ? { ownCgroup: input.ownCgroup } : {}),
  });
  const callSourceScans = new Map<string, Promise<StandSourceScanResult>>();
  const readSources = (
    stand: (typeof config.stands)[number],
  ): Promise<StandSourceScanResult> => {
    if (input.cache) return input.cache.scanSources(stand);
    const key = standSourceScanKey(stand);
    const existing = callSourceScans.get(key);
    if (existing) return existing;
    const pending = scanStandSources(stand);
    callSourceScans.set(key, pending);
    return pending;
  };
  const stands: DevStandStatusView[] = [];
  const rolesByStand = await observeRolesOfStands(config.stands, sharedRoleOptions);

  for (const stand of config.stands) {
    const stored = storedState.stands[stand.id];
    const roles = rolesByStand.get(stand.id) ?? [];
    let reclaimableBytes: number | null = null;
    let existingCount: number | null = null;
    if (input.cache) {
      const generation = `${stored?.lastPark?.at ?? ''}\0${stored?.lastWake?.at ?? ''}`;
      const measured = await input.cache.measureReclaimable({ stand, generation });
      reclaimableBytes = measured.reclaimableBytes;
      existingCount = measured.existingCount;
    } else {
      try {
        const presence = await inspectStandRecoverablePresence(
          stand.projectRoot,
          stand.recoverablePaths,
        );
        existingCount = presence.existingCount;
        if (presence.existingCount === 0) {
          reclaimableBytes = 0;
        } else if (input.measureSizes) {
          const measured = await measureStandReclaimableBytes(
            stand.projectRoot,
            stand.recoverablePaths,
          );
          reclaimableBytes = measured.reclaimableBytes;
          existingCount = measured.existingCount;
        }
      } catch {
        // tolerates: a tree that cannot be measured; the stand is then read as `unknown`, which is the answer.
        reclaimableBytes = null;
        existingCount = null;
      }
    }
    const sourceScan = activeRuns.status === 'ok' ? await readSources(stand) : undefined;
    const activity = await measureStandActivity({
      stand,
      stateRoot,
      activeRuns,
      ...(sourceScan ? { sourceScan } : {}),
      ...(input.profileFile ? { profileFile: input.profileFile } : {}),
      ...(input.cgroupRoot ? { cgroupRoot: input.cgroupRoot } : {}),
      ...(input.ownCgroup !== undefined ? { ownCgroup: input.ownCgroup } : {}),
    });
    const computed = computeDevStandState({
      stand,
      stored,
      roles,
      recoverableExistingCount: existingCount,
      activity,
      defaultIdleAfterSeconds: config.autoPark.defaultIdleAfterSeconds,
      now: nowDate,
    });
    const activePin = activePinOf(stored, nowDate.getTime());
    stands.push({
      id: stand.id,
      projectId: stand.projectId,
      projectRoot: stand.projectRoot,
      state: computed.state,
      since: computed.since,
      permanent: isStandPermanent(config, stand),
      pin: activePin,
      reclaimableBytes,
      lastFreedBytes: stored?.lastPark?.freedBytes ?? null,
      lastPark: stored?.lastPark ?? null,
      lastWake: stored?.lastWake ?? null,
      roles,
      activity,
    });
  }

  return NodeDevStandsReadResultSchema.parse({
    schema: 'node-dev-stands-read/v1',
    policyConfigured,
    autoParkEnabled: config.autoPark.enabled,
    observedAt,
    stands,
  });
}
