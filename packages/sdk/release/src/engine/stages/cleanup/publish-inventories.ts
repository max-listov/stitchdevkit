import path from 'node:path';
import { canonicalDigest } from '../../../../../src/canonical-json.ts';
import { resolveReleaseObservationIdentity } from '../../../contract/observation.ts';
import { convergeHostAppsDeploymentReleases } from '../../../host-apps/catalog.ts';
import type { CleanupReport } from '../../cleanup-schema.ts';
import { operatorLine } from '../../command-output.ts';
import { createReleaseLayout, getActiveReleaseSha } from '../../layout.ts';
import type { ReleaseOptions } from '../../options-schema.ts';
import {
  publishReleaseServingInventories,
  readReleaseServingInventory,
  releaseServingInventoryPath,
} from '../../release-inventory-evidence.ts';
import type { CleanupRetentionPersistence } from '../cleanup.ts';

/** The releases and worktrees the plan keeps, by SHA. */
export function retainedReleaseShas(report: CleanupReport): Set<string> {
  return new Set(
    report.capacityPlan?.items
      .filter(
        (item) =>
          (item.class === 'release' || item.class === 'worktree') &&
          item.action === 'retain',
      )
      .map((item) => item.artifactId) ?? [],
  );
}

/**
 * Publishes the inventories of the retained releases and proves they read back unchanged.
 *
 * Only a completed pass publishes: a partial or stale one did not settle what is retained.
 * The read-back goes through the persistence's own reader when the maintenance runner supplies
 * one, so the check sees what that runner will later read.
 */
export async function publishRetainedInventories(
  options: ReleaseOptions,
  persistence: CleanupRetentionPersistence | undefined,
  report: CleanupReport,
  retainedIds: ReadonlySet<string>,
): Promise<void> {
  const layout = createReleaseLayout(options);
  const retainedInventories =
    report.capacityResult?.status === 'completed'
      ? report.releaseInventoryEvidence.filter((entry) =>
          retainedIds.has(entry.artifactId),
        )
      : [];
  await publishReleaseServingInventories({
    runtimeRoot: layout.runtimeRoot,
    releasesRoot: layout.releasesRoot,
    sourceIntentSha: options.sha,
    observedAt: new Date().toISOString(),
    inventories: retainedInventories,
  });
  for (const inventory of retainedInventories) {
    const published = await (
      persistence?.readPublishedInventory ?? readReleaseServingInventory
    )(layout.runtimeRoot, inventory.artifactId);
    if (
      published === null ||
      canonicalDigest(published.inventory) !== canonicalDigest(inventory)
    )
      throw new Error(
        `release-inventory-publication-boundary-mismatch: ${releaseServingInventoryPath(
          layout.runtimeRoot,
          inventory.artifactId,
        )}`,
      );
  }
}

/**
 * Retires the catalog rows of the releases a completed pass removed.
 *
 * The catalog must keep naming the serving release, so a pass whose retained set omits it is
 * refused before the catalog is touched. Only a project with host apps enabled on a node with
 * a state root has a catalog.
 */
export async function convergeHostAppsCatalog(
  options: ReleaseOptions,
  report: CleanupReport,
  retainedIds: ReadonlySet<string>,
): Promise<void> {
  if (
    !options.project.hostApps?.enabled ||
    !options.nodeStateRoot ||
    report.capacityResult?.status !== 'completed'
  )
    return;
  const layout = createReleaseLayout(options);
  const identity = resolveReleaseObservationIdentity(options.project);
  const activeReleaseSha = await getActiveReleaseSha(layout);
  if (!identity)
    throw new Error('Host apps retention convergence requires release identity');
  if (activeReleaseSha && !retainedIds.has(activeReleaseSha))
    throw new Error(
      `Host apps retention convergence omitted active release: ${activeReleaseSha}`,
    );
  if (retainedIds.size === 0) return;
  const convergence = await convergeHostAppsDeploymentReleases({
    catalogFile: path.join(options.nodeStateRoot, 'catalog.json'),
    identity,
    runtimeRoot: layout.runtimeRoot,
    retainedReleaseShas: [...retainedIds],
  });
  if (convergence.removedReleaseShas.length > 0) {
    operatorLine(
      `✓ retired ${convergence.removedReleaseShas.length} removed release row(s) from host apps catalog`,
    );
  }
}
