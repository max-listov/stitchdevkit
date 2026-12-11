import { readFile } from 'node:fs/promises';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { lstatOrNull, parseJsonOrNull } from '../../../../src/index.ts';
import { RuntimeRouteSchema } from '../../contract/routing.ts';
import { LegacyPm2RuntimeTargetSchema } from '../../runtime/legacy-pm2-manifest.ts';
import { type HostAppsCatalog, HostAppsCatalogSchema } from '../contract.ts';

interface CatalogPruneSummary {
  prunedTargets: number;
  prunedReleaseTargets: number;
  prunedReleases: number;
  prunedDeployments: number;
  prunedRoutes: number;
}

interface CatalogMigrationResult {
  catalogFile: string;
  backupFile: string;
  originalBytes: Buffer;
  originalMode: number;
  migratedBytes: Buffer;
  summary: CatalogPruneSummary;
}

function partitionLegacyPm2Targets(targets: readonly unknown[]): {
  surviving: unknown[];
  prunedIds: Set<string>;
  prunedCount: number;
} {
  const surviving: unknown[] = [];
  const prunedIds = new Set<string>();
  let prunedCount = 0;
  for (const target of targets) {
    const legacy = LegacyPm2RuntimeTargetSchema.safeParse(target);
    if (legacy.success) {
      prunedCount += 1;
      prunedIds.add(legacy.data.id);
    } else {
      surviving.push(target);
    }
  }
  return { surviving, prunedIds, prunedCount };
}

interface AnalyzedDeployment {
  validationShape: Record<string, unknown>;
  hadEntries: boolean;
  survivingTargetCount: number;
  emptyReleaseIndices: Set<number>;
  prunedTargets: number;
  prunedReleaseTargets: number;
  prunedRoutes: number;
}

function analyzeDeployment(entry: unknown): AnalyzedDeployment | null {
  const record = z.record(z.string(), z.unknown()).safeParse(entry);
  if (!record.success) return null;
  const deployment = record.data;
  if (!Array.isArray(deployment.targets)) return null;

  const targetSplit = partitionLegacyPm2Targets(deployment.targets);
  let prunedReleaseTargets = 0;
  const emptyReleaseIndices = new Set<number>();
  let validationReleases: unknown[] | undefined;

  if (Object.hasOwn(deployment, 'releases') && deployment.releases !== undefined) {
    if (!Array.isArray(deployment.releases)) return null;
    validationReleases = [];
    for (const [index, releaseEntry] of deployment.releases.entries()) {
      const releaseRecord = z.record(z.string(), z.unknown()).safeParse(releaseEntry);
      if (!releaseRecord.success || !Array.isArray(releaseRecord.data.targets)) {
        return null;
      }
      const releaseSplit = partitionLegacyPm2Targets(releaseRecord.data.targets);
      prunedReleaseTargets += releaseSplit.prunedCount;
      if (releaseRecord.data.targets.length > 0 && releaseSplit.surviving.length === 0) {
        emptyReleaseIndices.add(index);
      }
      validationReleases.push({
        ...releaseRecord.data,
        targets: releaseSplit.surviving,
      });
    }
  }

  let validationRoutes: unknown[] | undefined;
  let prunedRoutes = 0;
  if (Object.hasOwn(deployment, 'routes') && deployment.routes !== undefined) {
    if (!Array.isArray(deployment.routes)) return null;
    const survivingIds = new Set<string>();
    for (const target of targetSplit.surviving) {
      const targetRecord = z.record(z.string(), z.unknown()).safeParse(target);
      if (targetRecord.success && typeof targetRecord.data.id === 'string') {
        survivingIds.add(targetRecord.data.id);
      }
    }
    const removedIds = new Set(
      [...targetSplit.prunedIds].filter((id) => !survivingIds.has(id)),
    );
    validationRoutes = [];
    for (const route of deployment.routes) {
      const parsedRoute = RuntimeRouteSchema.safeParse(route);
      if (parsedRoute.success && removedIds.has(parsedRoute.data.targetId)) {
        prunedRoutes += 1;
      } else {
        validationRoutes.push(route);
      }
    }
  }

  const validationShape: Record<string, unknown> = {
    ...deployment,
    targets: targetSplit.surviving,
    ...(validationReleases !== undefined ? { releases: validationReleases } : {}),
    ...(validationRoutes !== undefined ? { routes: validationRoutes } : {}),
  };
  const hadEntries =
    deployment.targets.length > 0 ||
    (Array.isArray(deployment.releases) && deployment.releases.length > 0);
  return {
    validationShape,
    hadEntries,
    survivingTargetCount: targetSplit.surviving.length,
    emptyReleaseIndices,
    prunedTargets: targetSplit.prunedCount,
    prunedReleaseTargets,
    prunedRoutes,
  };
}

/**
 * Pure fail-closed pruner for `<= 0.309.x` `catalog.json` files carrying retired `kind: "pm2"`
 * target entries.
 *
 * Validates the entire catalog (every deployment shell, release shell, surviving target, route,
 * and strict key set) against `HostAppsCatalogSchema` before dropping emptied PM2 releases and
 * deployments, so corrupt JSON, malformed PM2 targets, unknown target kinds, or stray keys
 * always fail closed.
 */
function pruneLegacyPm2Catalog(
  raw: unknown,
):
  | { migrated: true; catalog: HostAppsCatalog; summary: CatalogPruneSummary }
  | { migrated: false } {
  if (HostAppsCatalogSchema.safeParse(raw).success) return { migrated: false };
  const record = z.record(z.string(), z.unknown()).safeParse(raw);
  if (!record.success) return { migrated: false };
  const source = record.data;
  if (
    source.schema !== 'host-apps-catalog/v1' ||
    typeof source.revision !== 'number' ||
    !Number.isSafeInteger(source.revision) ||
    source.revision < 0 ||
    !Array.isArray(source.deployments)
  ) {
    return { migrated: false };
  }

  const analyzed: AnalyzedDeployment[] = [];
  let prunedTargets = 0;
  let prunedReleaseTargets = 0;
  let prunedRoutes = 0;
  for (const entry of source.deployments) {
    const item = analyzeDeployment(entry);
    if (item === null) return { migrated: false };
    analyzed.push(item);
    prunedTargets += item.prunedTargets;
    prunedReleaseTargets += item.prunedReleaseTargets;
    prunedRoutes += item.prunedRoutes;
  }
  if (prunedTargets === 0 && prunedReleaseTargets === 0) return { migrated: false };

  const validation = HostAppsCatalogSchema.safeParse({
    ...source,
    deployments: analyzed.map((item) => item.validationShape),
  });
  if (!validation.success) return { migrated: false };

  let prunedReleases = 0;
  let prunedDeployments = 0;
  const finalDeployments: HostAppsCatalog['deployments'] = [];
  for (const [index, deployment] of validation.data.deployments.entries()) {
    const meta = analyzed[index];
    if (!meta) return { migrated: false };
    const releases = deployment.releases.filter(
      (_release, releaseIndex) => !meta.emptyReleaseIndices.has(releaseIndex),
    );
    prunedReleases += deployment.releases.length - releases.length;
    if (meta.hadEntries && meta.survivingTargetCount === 0 && releases.length === 0) {
      prunedDeployments += 1;
      continue;
    }
    finalDeployments.push({ ...deployment, releases });
  }

  const catalog = HostAppsCatalogSchema.parse({
    ...validation.data,
    revision: validation.data.revision + 1,
    deployments: finalDeployments,
  });
  return {
    migrated: true,
    catalog,
    summary: {
      prunedTargets,
      prunedReleaseTargets,
      prunedReleases,
      prunedDeployments,
      prunedRoutes,
    },
  };
}

/**
 * Migrates an installed `catalog.json` that fails strict `HostAppsCatalogSchema` solely due to
 * retired `0.309.x` `kind: "pm2"` target entries.
 *
 * Writes a one-time `0600` backup at `<catalogFile>.pre-pm2-removal` (refusing symlinks or
 * non-regular paths fail-closed), then atomically writes the pruned catalog and returns the
 * original bytes and mode for transactional rollback.
 */
export async function migrateLegacyPm2Catalog(
  catalogFile: string,
): Promise<CatalogMigrationResult | null> {
  const existing = await lstatOrNull(catalogFile);
  if (existing === null || !existing.isFile()) return null;
  const originalMode = existing.mode & 0o777;
  const originalBytes = await readFile(catalogFile);
  const raw = parseJsonOrNull(originalBytes.toString('utf8'));
  if (raw === null) return null;

  const pruned = pruneLegacyPm2Catalog(raw);
  if (!pruned.migrated) return null;

  const backupFile = `${catalogFile}.pre-pm2-removal`;
  const backupStat = await lstatOrNull(backupFile);
  if (backupStat !== null) {
    if (!backupStat.isFile()) {
      throw new Error(
        `host-apps-catalog-backup-unwritable: ${backupFile} is not a regular file`,
      );
    }
  } else {
    await writeFileAtomic(backupFile, originalBytes, {
      mode: 0o600,
      replace: false,
      durability: 'directory',
    });
  }

  const migratedBytes = Buffer.from(
    `${JSON.stringify(pruned.catalog, null, 2)}\n`,
    'utf8',
  );
  await writeFileAtomic(catalogFile, migratedBytes, {
    mode: originalMode || 0o640,
    durability: 'directory',
  });
  const {
    prunedTargets,
    prunedReleaseTargets,
    prunedReleases,
    prunedDeployments,
    prunedRoutes,
  } = pruned.summary;
  console.error(
    '→ node catalog: pruned legacy 0.309.x pm2 entries (' +
      `${prunedTargets} target(s), ${prunedReleaseTargets} release target(s), ` +
      `${prunedReleases} empty release(s), ${prunedDeployments} empty deployment(s), ` +
      `${prunedRoutes} route(s); revision ${pruned.catalog.revision}); backup saved as ${backupFile}`,
  );
  return {
    catalogFile,
    backupFile,
    originalBytes,
    originalMode: originalMode || 0o640,
    migratedBytes,
    summary: pruned.summary,
  };
}
