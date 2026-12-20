import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { anchoredChild } from '../../../../src/anchored-path.ts';
import { isMissing, lstatOrNullSync } from '../../../../src/fs-presence.ts';
import { canonicalDigest } from '../../../../src/index.ts';
import { errnoCodeOf } from '../../../../src/os-errno.ts';
import { readNodeMemoryPauses } from '../../run/node-memory-pauses.ts';
import { kernelFileLockIsAvailable } from '../../system/kernel-file-lock.ts';
import { nodeStateLockFile } from '../state-lock.ts';
import { inspectNodeActiveRuns, standRuns } from './activity.ts';
import {
  assertTreeWithinOneMount,
  type TreeProbes,
  walkAnchoredParent,
} from './anchored-walk.ts';
import type {
  DevStandRoleDeclaration,
  DevStandRoleObservation,
  NodeDevStandDeclaration,
} from './contract.ts';
import { DevStandError } from './errors.ts';
import {
  type DiscoveredNextCacheTarget,
  discoverNextCacheTargets,
  evaluateNextCacheLiveness,
  identityOfStats,
  instantOfNs,
  isExpiredAt,
  measureNextCacheTree,
  nsOfInstant,
  type ProcessLivenessSample,
  readProcfsLivenessPaths,
  sameCacheIdentity,
} from './next-cache-discovery.ts';
import {
  DEV_STAND_NEXT_CACHE_DEFAULT_MAX_AGE_MS,
  DEV_STAND_NEXT_CACHE_REMOVING_PREFIX,
  type DevStandNextCacheApplyRefusal,
  type DevStandNextCacheEntryRefusal,
  type DevStandNextCachePlan,
  type DevStandNextCachePlanEntry,
  DevStandNextCachePlanRefused,
  DevStandNextCachePlanSchema,
  type DevStandNextCacheReceipt,
  type DevStandNextCacheReceiptEntry,
  DevStandNextCacheReceiptSchema,
} from './next-cache-schema.ts';
import {
  discoverNodeDevStands,
  resolveDevStandsStateRoot,
  withDevStandLock,
} from './policy-store.ts';
import {
  observeRolesOfStands,
  observeStandRoles,
  type RoleControlOptions,
} from './role-control.ts';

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

function evaluateRoleAndPauseGuards(input: {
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

async function readPausedUnitSet(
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

async function applyPlanEntry(input: {
  entry: DevStandNextCachePlanEntry;
  stand: NodeDevStandDeclaration | undefined;
  stateRoot: string;
  maxAgeMs: number;
  nowMs: number;
  probes: DevStandNextCacheProbes;
}): Promise<DevStandNextCacheReceiptEntry> {
  const { entry, stand, stateRoot, maxAgeMs, nowMs, probes } = input;
  const receipt = (
    outcome: DevStandNextCacheReceiptEntry['outcome'],
    reason: DevStandNextCacheApplyRefusal | null = null,
  ): DevStandNextCacheReceiptEntry => ({
    standId: entry.standId,
    projectId: entry.projectId,
    relativePath: entry.relativePath,
    kind: entry.kind,
    outcome,
    reason,
    bytes: outcome === 'removed' ? entry.bytes : 0,
  });

  if (entry.verdict !== 'expired') return receipt('kept', entry.reason);
  if (stand === undefined || stand.projectRoot !== entry.projectRoot)
    return receipt('refused', 'stand-changed');

  const segments = entry.relativePath.split('/');
  const leaf = segments.pop() ?? '';
  const nextDirSegment = segments.at(-1);
  if (
    nextDirSegment !== '.next' ||
    (leaf !== 'dev' &&
      leaf !== 'diagnostics' &&
      !leaf.startsWith(DEV_STAND_NEXT_CACHE_REMOVING_PREFIX))
  )
    return receipt('refused', 'stand-changed');

  const appRelSegments = segments.slice(0, -1);
  type LockJudgeResult =
    | { readonly status: 'staged'; readonly stagedPath: string; readonly rootDev: number }
    | { readonly status: 'done'; readonly entry: DevStandNextCacheReceiptEntry };

  let judged: LockJudgeResult;
  try {
    judged = await withDevStandLock<LockJudgeResult>(
      stateRoot,
      stand.id,
      async () => {
        const observations = await observeStandRoles(stand, probes.roleOptions);
        const pausedUnits = await readPausedUnitSet(probes);
        const appDirPath = path.resolve(stand.projectRoot, ...appRelSegments);
        const roleRefusal = evaluateRoleAndPauseGuards({
          stand,
          appDirPath,
          observations,
          pausedUnits,
        });
        if (roleRefusal !== null) {
          return { status: 'done', entry: receipt('refused', roleRefusal) };
        }
        const activeRuns = await inspectNodeActiveRuns({
          stateRoot,
          ...(probes.profileFile ? { profileFile: probes.profileFile } : {}),
          ...(probes.cgroupRoot ? { cgroupRoot: probes.cgroupRoot } : {}),
          ...(probes.ownCgroup !== undefined ? { ownCgroup: probes.ownCgroup } : {}),
        });
        if (activeRuns.status === 'unavailable') {
          return { status: 'done', entry: receipt('refused', 'activity-unavailable') };
        }
        if ((await standRuns(stand, activeRuns, true)).count > 0) {
          return { status: 'done', entry: receipt('refused', 'active-run') };
        }
        const samples = await (
          probes.processPaths ?? (() => readProcfsLivenessPaths())
        )();
        const nextDirPath = path.resolve(stand.projectRoot, ...segments);
        const targetPath = path.join(nextDirPath, leaf);
        const liveness = evaluateNextCacheLiveness({
          targetPath,
          nextDirPath,
          appDirPath,
          samples,
        });
        if (liveness !== 'idle') {
          return { status: 'done', entry: receipt('refused', liveness) };
        }

        return await walkAnchoredParent<LockJudgeResult>({
          projectRoot: stand.projectRoot,
          parentSegments: segments,
          label: entry.relativePath,
          onMissingParent: 'pass-missing',
          action: async (parent) => {
            if (parent.missingParent) {
              return { status: 'done', entry: receipt('gone') };
            }
            const anchoredLeaf = anchoredChild(
              parent.parentLocation,
              parent.parentFd,
              leaf,
            );
            let leafStats: Stats;
            try {
              leafStats = await lstat(anchoredLeaf);
            } catch (error) {
              if (isMissing(error)) {
                return { status: 'done', entry: receipt('gone') };
              }
              throw error;
            }
            if (
              leafStats.isSymbolicLink() ||
              !leafStats.isDirectory() ||
              leafStats.dev !== parent.rootStat.dev ||
              !sameCacheIdentity(identityOfStats(leafStats), entry.identity)
            ) {
              return { status: 'done', entry: receipt('refused', 'identity-changed') };
            }
            if (entry.kind !== 'interrupted-removal') {
              const measured = await measureNextCacheTree(anchoredLeaf);
              const plannedNs =
                entry.lastUsedAt === null ? 0n : nsOfInstant(entry.lastUsedAt);
              if (
                measured.lastUsedNs > plannedNs ||
                !isExpiredAt(nowMs, measured.lastUsedNs, maxAgeMs)
              ) {
                return {
                  status: 'done',
                  entry: receipt('refused', 'changed-after-plan'),
                };
              }
            }
            await assertTreeWithinOneMount(
              anchoredLeaf,
              parent.rootStat.dev,
              entry.relativePath,
              probes.treeProbes,
            );
            await parent.verifyChain();
            if (entry.kind === 'interrupted-removal') {
              return {
                status: 'staged',
                stagedPath: targetPath,
                rootDev: parent.rootStat.dev,
              };
            }
            const stagedName = `${DEV_STAND_NEXT_CACHE_REMOVING_PREFIX}${randomUUID()}`;
            const anchoredStaged = anchoredChild(
              parent.parentLocation,
              parent.parentFd,
              stagedName,
            );
            await rename(anchoredLeaf, anchoredStaged);
            return {
              status: 'staged',
              stagedPath: path.join(nextDirPath, stagedName),
              rootDev: parent.rootStat.dev,
            };
          },
        });
      },
      0,
    );
  } catch (error) {
    if (error instanceof DevStandError) {
      if (error.code === 'stand-busy') return receipt('refused', 'occupied');
      if (error.code === 'recoverable-path-symlink') return receipt('refused', 'symlink');
      if (error.code === 'recoverable-path-cross-filesystem')
        return receipt('refused', 'cross-filesystem');
    }
    throw error;
  }

  if (judged.status === 'done') return judged.entry;

  try {
    await assertTreeWithinOneMount(
      judged.stagedPath,
      judged.rootDev,
      entry.relativePath,
      probes.treeProbes,
    );
  } catch (error) {
    if (
      error instanceof DevStandError &&
      error.code === 'recoverable-path-cross-filesystem'
    ) {
      return receipt('refused', 'cross-filesystem');
    }
    throw error;
  }
  await rm(judged.stagedPath, { recursive: true, force: true });
  return receipt('removed');
}

/**
 * Applies an unchanged `dev-stand-next-cache-plan/v1`, re-verifying every guard under each
 * stand's lock before atomically renaming and removing expired `.next/dev` and `.next/diagnostics`.
 */
export async function applyDevStandNextCacheRetention(
  plan: unknown,
  probes: DevStandNextCacheProbes = {},
): Promise<DevStandNextCacheReceipt> {
  const parsed = DevStandNextCachePlanSchema.safeParse(plan);
  if (!parsed.success)
    throw new DevStandNextCachePlanRefused('the plan is not a plan of this version');
  const { planId, ...body } = parsed.data;
  if (canonicalDigest(body) !== planId)
    throw new DevStandNextCachePlanRefused('the plan was changed after it was made');

  const nowMs = (probes.now ?? Date.now)();
  const config = await discoverNodeDevStands(probes.profileFile, {
    systemdUnitDir: probes.systemdUnitDir,
  });
  const stateRoot = await resolveDevStandsStateRoot(probes);
  const standsById = new Map(config.stands.map((stand) => [stand.id, stand]));

  const entries: DevStandNextCacheReceiptEntry[] = [];
  for (const entry of body.entries) {
    entries.push(
      await applyPlanEntry({
        entry,
        stand: standsById.get(entry.standId),
        stateRoot,
        maxAgeMs: body.maxAgeMs,
        nowMs,
        probes,
      }),
    );
  }

  return DevStandNextCacheReceiptSchema.parse({
    schema: 'dev-stand-next-cache-receipt/v1',
    planId,
    appliedAt: new Date(nowMs).toISOString(),
    entries,
    removedBytes: entries.reduce((sum, item) => sum + item.bytes, 0),
  });
}
