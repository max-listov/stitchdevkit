import { randomUUID } from 'node:crypto';
import type { Stats } from 'node:fs';
import { lstat, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { anchoredChild } from '../../../../src/anchored-path.ts';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import { isMissing, lstatOrNull } from '../../../../src/fs-presence.ts';
import { errnoCodeOf } from '../../../../src/os-errno.ts';
import { inspectNodeActiveRuns, standRuns } from './activity.ts';
import { assertTreeWithinOneMount, walkAnchoredParent } from './anchored-walk.ts';
import { activePinOf, type NodeDevStandDeclaration } from './contract.ts';
import { DevStandError } from './errors.ts';
import {
  evaluateNextCacheLiveness,
  isExpiredAt,
  measureNextCacheTree,
  nsOfInstant,
  readProcfsLivenessPaths,
  sameCacheIdentity,
} from './next-cache-discovery.ts';
import {
  type DevStandNextCacheProbes,
  evaluateRoleAndPauseGuards,
  readPausedUnitSet,
} from './next-cache-retention.ts';
import {
  DEV_STAND_NEXT_CACHE_REMOVING_PREFIX,
  type DevStandNextCacheApplyRefusal,
  type DevStandNextCachePlanEntry,
  DevStandNextCachePlanRefused,
  DevStandNextCachePlanSchema,
  type DevStandNextCacheReceipt,
  type DevStandNextCacheReceiptEntry,
  DevStandNextCacheReceiptSchema,
} from './next-cache-schema.ts';
import { discoverNextCacheTargets, identityOfStats } from './next-output-discovery.ts';
import {
  discoverNodeDevStands,
  isStandPermanent,
  readDevStandsState,
  resolveDevStandsStateRoot,
  withDevStandLock,
} from './policy-store.ts';
import { observeStandRoles } from './role-control.ts';

/** An account may not write another's tree: that entry stays, and the others are still removed. */
function isPermissionRefusal(error: unknown): boolean {
  const code = errnoCodeOf(error);
  return code === 'EACCES' || code === 'EPERM';
}

async function applyPlanEntry(input: {
  entry: DevStandNextCachePlanEntry;
  stand: NodeDevStandDeclaration | undefined;
  permanent: boolean;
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
  const parentPath = path.resolve(stand.projectRoot, ...segments);
  const targetPath = path.join(parentPath, leaf);
  type LockJudgeResult =
    | { readonly status: 'staged'; readonly stagedPath: string; readonly rootDev: number }
    | { readonly status: 'done'; readonly entry: DevStandNextCacheReceiptEntry };

  let judged: LockJudgeResult;
  try {
    judged = await withDevStandLock<LockJudgeResult>(
      stateRoot,
      stand.id,
      async () => {
        const stored = (await readDevStandsState(stateRoot)).stands[stand.id];
        if (activePinOf(stored, nowMs) !== null) {
          return { status: 'done', entry: receipt('refused', 'pinned') };
        }
        /* The plan names a path; that Next.js wrote it is found out again here. */
        const target = (await discoverNextCacheTargets(stand.projectRoot)).find(
          (found) => found.relativePath === entry.relativePath,
        );
        if (target === undefined || target.kind !== entry.kind) {
          const gone = (await lstatOrNull(targetPath)) === null;
          return {
            status: 'done',
            entry: gone ? receipt('gone') : receipt('refused', 'stand-changed'),
          };
        }
        const observations = await observeStandRoles(stand, probes.roleOptions);
        const pausedUnits = await readPausedUnitSet(probes);
        const roleRefusal = evaluateRoleAndPauseGuards({
          stand,
          permanent: input.permanent,
          target,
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
        const liveness = evaluateNextCacheLiveness({
          targetPath: target.absolutePath,
          nextDirPath: target.nextDirPath,
          appDirPath: target.appDirPath,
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
              stagedPath: path.join(parentPath, stagedName),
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
    if (isPermissionRefusal(error)) return receipt('refused', 'unreadable');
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
  try {
    await rm(judged.stagedPath, { recursive: true, force: true });
  } catch (error) {
    if (isPermissionRefusal(error)) return receipt('refused', 'unreadable');
    throw error;
  }
  return receipt('removed');
}

/**
 * Applies an unchanged `dev-stand-next-cache-plan/v1`, re-verifying every guard under each
 * stand's lock before atomically renaming and removing what Next.js left there.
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
    const stand = standsById.get(entry.standId);
    entries.push(
      await applyPlanEntry({
        entry,
        stand,
        permanent: stand !== undefined && isStandPermanent(config, stand),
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
