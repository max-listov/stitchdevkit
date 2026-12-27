import path from 'node:path';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import { lstatOrNullSync } from '../../../../src/fs-presence.ts';
import { errnoCodeOf } from '../../../../src/os-errno.ts';
import { readNodeMemoryPauses } from '../../run/node-memory-pauses.ts';
import { kernelFileLockIsAvailable } from '../../system/kernel-file-lock.ts';
import { nodeStateLockFile } from '../state-lock.ts';
import { inspectNodeActiveRuns, standRuns } from './activity.ts';
import type { TreeProbes } from './anchored-walk.ts';
import {
  activePinOf,
  type DevStandRoleDeclaration,
  type DevStandRoleObservation,
  type NodeDevStandDeclaration,
} from './contract.ts';
import {
  type DiscoveredNextCacheTarget,
  discoverNextCacheTargets,
  evaluateNextCacheLiveness,
  instantOfNs,
  isExpiredAt,
  measureNextCacheTree,
  type ProcessLivenessSample,
  readProcfsLivenessPaths,
} from './next-cache-discovery.ts';
import {
  DEV_STAND_NEXT_CACHE_DEFAULT_MAX_AGE_MS,
  type DevStandNextCacheEntryRefusal,
  type DevStandNextCachePlan,
  type DevStandNextCachePlanEntry,
  DevStandNextCachePlanRefused,
  DevStandNextCachePlanSchema,
} from './next-cache-schema.ts';
import {
  discoverNodeDevStands,
  readDevStandsState,
  resolveDevStandsStateRoot,
} from './policy-store.ts';
import { observeRolesOfStands, type RoleControlOptions } from './role-control.ts';

export interface DevStandNextCacheProbes {
  profileFile?: string;
  stateRoot?: string;
  systemdUnitDir?: string | null;
  roleOptions?: RoleControlOptions;
  cgroupRoot?: string;
  ownCgroup?: string | null;
  maxAgeMs?: number;
  now?: () => number;
  processPaths?: () => Promise<ProcessLivenessSample[] | null>;
  pausedUnits?: () => Promise<ReadonlySet<string> | null>;
  treeProbes?: TreeProbes;
}

function sameOrNested(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  return a === b || a.startsWith(`${b}${path.sep}`) || b.startsWith(`${a}${path.sep}`);
}

/**
 * Selects the stand roles responsible for `appDirPath`: every role with unknown `workingDirectory`
 * or whose `workingDirectory` equals, encloses, or lives inside `appDirPath`. If a stand declares
 * roles and none specifically matches `appDirPath`, falls back fail-closed to all roles.
 */
function owningRolesForAppDir(
  stand: NodeDevStandDeclaration,
  appDirPath: string,
): readonly DevStandRoleDeclaration[] {
  if (stand.roles.length === 0) return [];
  const matched = stand.roles.filter(
    (role) =>
      role.workingDirectory === undefined ||
      sameOrNested(role.workingDirectory, appDirPath),
  );
  return matched.length > 0 ? matched : stand.roles;
}

export function evaluateRoleAndPauseGuards(input: {
  stand: NodeDevStandDeclaration;
  appDirPath: string;
  observations: readonly DevStandRoleObservation[];
  pausedUnits: ReadonlySet<string> | null;
}): Extract<
  DevStandNextCacheEntryRefusal,
  'stand-running' | 'stand-status-unknown' | 'memory-paused' | 'activity-unavailable'
> | null {
  const owning = owningRolesForAppDir(input.stand, input.appDirPath);
  if (owning.length === 0) return null;
  const byId = new Map(input.observations.map((obs) => [obs.id, obs]));
  for (const role of owning) {
    const obs = byId.get(role.id);
    if (!obs || obs.status === 'unknown') return 'stand-status-unknown';
    if (obs.status === 'running') return 'stand-running';
  }
  if (input.pausedUnits === null) return 'activity-unavailable';
  for (const role of owning) {
    if (input.pausedUnits.has(role.unit)) return 'memory-paused';
  }
  return null;
}

export async function readPausedUnitSet(
  probes: DevStandNextCacheProbes,
): Promise<ReadonlySet<string> | null> {
  if (probes.pausedUnits !== undefined) return probes.pausedUnits();
  const snapshot = await readNodeMemoryPauses({
    ...(probes.profileFile === undefined ? {} : { profileFile: probes.profileFile }),
  });
  if (snapshot.status !== 'ok') return null;
  const units = new Set<string>();
  for (const entry of snapshot.pauses) {
    for (const standUnit of entry.stands) units.add(standUnit);
  }
  return units;
}

async function isStandLockOccupied(stateRoot: string, standId: string): Promise<boolean> {
  const lockFile = nodeStateLockFile(stateRoot, `dev-stand-${standId}`);
  /* Never create an absent lock file during read-only planning. */
  if (lstatOrNullSync(lockFile) === null) return false;
  return !(await kernelFileLockIsAvailable(lockFile));
}

async function planStandTarget(input: {
  stand: NodeDevStandDeclaration;
  target: DiscoveredNextCacheTarget;
  observations: readonly DevStandRoleObservation[];
  pausedUnits: ReadonlySet<string> | null;
  standLockOccupied: boolean;
  standActiveRunRefusal: 'active-run' | 'activity-unavailable' | null;
  pinned: boolean;
  processSamples: () => Promise<ProcessLivenessSample[] | null>;
  nowMs: number;
  maxAgeMs: number;
}): Promise<DevStandNextCachePlanEntry> {
  const { stand, target } = input;
  const base: Omit<DevStandNextCachePlanEntry, 'verdict' | 'reason'> = {
    standId: stand.id,
    projectId: stand.projectId,
    projectRoot: stand.projectRoot,
    relativePath: target.relativePath,
    kind: target.kind,
    identity: target.identity,
    lastUsedAt: null,
    bytes: 0,
  };
  const refuse = (
    reason: DevStandNextCacheEntryRefusal,
    measured?: { lastUsedAt: string | null; bytes: number },
  ): DevStandNextCachePlanEntry => ({
    ...base,
    ...(measured ?? {}),
    verdict: 'refused',
    reason,
  });

  if (target.preRefusal !== null) return refuse(target.preRefusal);

  let measured: { lastUsedNs: bigint; bytes: number };
  try {
    measured = await measureNextCacheTree(target.absolutePath);
  } catch (error) {
    const code = errnoCodeOf(error);
    if (code === 'EACCES' || code === 'EPERM') return refuse('unreadable');
    throw error;
  }
  const metrics = {
    lastUsedAt: instantOfNs(measured.lastUsedNs),
    bytes: measured.bytes,
  };

  if (input.standLockOccupied) return refuse('occupied', metrics);
  if (input.pinned) return refuse('pinned', metrics);

  const roleRefusal = evaluateRoleAndPauseGuards({
    stand,
    appDirPath: target.appDirPath,
    observations: input.observations,
    pausedUnits: input.pausedUnits,
  });
  if (roleRefusal !== null) return refuse(roleRefusal, metrics);

  if (input.standActiveRunRefusal !== null)
    return refuse(input.standActiveRunRefusal, metrics);

  const liveness = evaluateNextCacheLiveness({
    targetPath: target.absolutePath,
    nextDirPath: target.nextDirPath,
    appDirPath: target.appDirPath,
    samples: await input.processSamples(),
  });
  if (liveness !== 'idle') return refuse(liveness, metrics);

  const expired =
    target.kind === 'interrupted-removal' ||
    isExpiredAt(input.nowMs, measured.lastUsedNs, input.maxAgeMs);
  return {
    ...base,
    ...metrics,
    verdict: expired ? 'expired' : 'fresh',
    reason: null,
  };
}

/**
 * Plans retention of `.next/dev` and `.next/diagnostics` caches across all discovered dev stands
 * and parking-policy checkouts without modifying any file or lock on disk.
 */
export async function planDevStandNextCacheRetention(
  probes: DevStandNextCacheProbes = {},
): Promise<DevStandNextCachePlan> {
  const maxAgeMs = probes.maxAgeMs ?? DEV_STAND_NEXT_CACHE_DEFAULT_MAX_AGE_MS;
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs < 0)
    throw new DevStandNextCachePlanRefused(`invalid maxAgeMs: ${maxAgeMs}`);

  const nowMs = (probes.now ?? Date.now)();
  const config = await discoverNodeDevStands(probes.profileFile, {
    systemdUnitDir: probes.systemdUnitDir,
  });
  const stateRoot = await resolveDevStandsStateRoot(probes);
  const stored = (await readDevStandsState(stateRoot)).stands;
  const rolesByStand = await observeRolesOfStands(config.stands, probes.roleOptions);
  const activeRuns = await inspectNodeActiveRuns({
    stateRoot,
    ...(probes.profileFile ? { profileFile: probes.profileFile } : {}),
    ...(probes.cgroupRoot ? { cgroupRoot: probes.cgroupRoot } : {}),
    ...(probes.ownCgroup !== undefined ? { ownCgroup: probes.ownCgroup } : {}),
  });
  const pausedUnits = await readPausedUnitSet(probes);

  const readSamples = probes.processPaths ?? (() => readProcfsLivenessPaths());
  let cachedSamples: Promise<ProcessLivenessSample[] | null> | undefined;
  const processSamples = () => {
    cachedSamples ??= readSamples();
    return cachedSamples;
  };

  const entries: DevStandNextCachePlanEntry[] = [];
  for (const stand of config.stands) {
    const targets = await discoverNextCacheTargets(stand.projectRoot);
    if (targets.length === 0) continue;
    const standLockOccupied = await isStandLockOccupied(stateRoot, stand.id);
    let standActiveRunRefusal: 'active-run' | 'activity-unavailable' | null = null;
    if (activeRuns.status === 'unavailable') {
      standActiveRunRefusal = 'activity-unavailable';
    } else if ((await standRuns(stand, activeRuns, true)).count > 0) {
      standActiveRunRefusal = 'active-run';
    }
    const observations = rolesByStand.get(stand.id) ?? [];
    for (const target of targets) {
      entries.push(
        await planStandTarget({
          stand,
          target,
          observations,
          pausedUnits,
          standLockOccupied,
          standActiveRunRefusal,
          pinned: activePinOf(stored[stand.id], nowMs) !== null,
          processSamples,
          nowMs,
          maxAgeMs,
        }),
      );
    }
  }

  const body: Omit<DevStandNextCachePlan, 'planId'> = {
    schema: 'dev-stand-next-cache-plan/v1',
    plannedAt: new Date(nowMs).toISOString(),
    maxAgeMs,
    entries,
  };
  return DevStandNextCachePlanSchema.parse({ ...body, planId: canonicalDigest(body) });
}
