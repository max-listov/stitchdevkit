import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import {
  ActiveRuntimeManifestEntrySchema,
  type ActiveRuntimeManifestSet,
  ReadableActiveRuntimeManifestSetSchema,
} from '../contract/active-runtime-manifest.ts';
import { ProductionRuntimeManifestSchema } from '../contract/runtime-manifest.ts';
import {
  type DeploymentReservationRegistry,
  DeploymentReservationRegistrySchema,
} from '../deployment/reservation-contract.ts';
import { readDeploymentReservations } from '../deployment/reservation-registry.ts';
import {
  type DeploymentRootRegistry,
  DeploymentRootRegistrySchema,
  readDeploymentRootRegistry,
} from '../deployment/roots.ts';
import { RUNTIME_MANIFEST_RELATIVE_PATH } from '../engine/owned-release-paths.ts';
import { readCutoverJournal } from '../node/observation/cutover/observation-cutover-history.ts';
import type { ObservationCutoverHistory } from '../node/observation/cutover/observation-cutover-history-contract.ts';
import {
  digestRuntimeManifestSource,
  readActiveRuntimeManifestSet,
} from '../runtime/manifest-registry.ts';
import { readHostAppsCatalog } from './catalog.ts';
import { type HostAppsCatalog, HostAppsCatalogSchema } from './contract.ts';
import {
  type HostAppsIdentityCutoverPreview,
  HostAppsIdentityCutoverPreviewSchema,
  type HostAppsIdentityCutoverRefusalReason,
  type HostAppsIdentityCutoverRequest,
  HostAppsIdentityCutoverRequestSchema,
} from './identity-cutover-contract.ts';
import { readOptionalFile } from './identity-cutover-storage.ts';

interface CutoverPlan {
  preview: Extract<HostAppsIdentityCutoverPreview, { status: 'ready' }>;
  catalog: HostAppsCatalog;
  roots: DeploymentRootRegistry;
  reservations: DeploymentReservationRegistry;
  activeManifests: ActiveRuntimeManifestSet;
  observationHistory: ObservationCutoverHistory;
}

type RefusedPreview = Extract<HostAppsIdentityCutoverPreview, { status: 'refused' }>;

function digest(value: unknown): string {
  return canonicalDigest(value);
}

function sameIdentity(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function refused(reason: HostAppsIdentityCutoverRefusalReason): RefusedPreview {
  const result = HostAppsIdentityCutoverPreviewSchema.parse({
    schema: 'host-apps-identity-cutover-preview/v1',
    status: 'refused',
    reason,
  });
  if (result.status !== 'refused') throw new Error('identity-cutover-refusal-invalid');
  return result;
}

async function currentReleaseRoot(runtimeRoot: string): Promise<string | null> {
  return realpath(path.join(runtimeRoot, 'current')).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
}

export async function buildIdentityCutoverPlan(input: {
  stateRoot: string;
  catalogFile: string;
  request: HostAppsIdentityCutoverRequest;
  now: () => Date;
}): Promise<CutoverPlan | RefusedPreview> {
  const request = HostAppsIdentityCutoverRequestSchema.parse(input.request);
  const [catalog, roots, reservations, activeManifests, servingRoot] = await Promise.all([
    readHostAppsCatalog(input.catalogFile),
    readDeploymentRootRegistry(input.stateRoot),
    readDeploymentReservations(input.stateRoot),
    readActiveRuntimeManifestSet(request.targetRuntimeRoot),
    currentReleaseRoot(request.targetRuntimeRoot),
  ]);
  if (catalog.revision !== request.expectedCatalogRevision) {
    return refused('stale-catalog-revision');
  }
  const sourceDeployment = catalog.deployments.find((entry) =>
    sameIdentity(entry.identity, request.sourceIdentity),
  );
  if (!sourceDeployment) return refused('source-deployment-not-found');

  const expectedReleaseRoot = path.resolve(
    request.targetRuntimeRoot,
    'releases',
    request.targetReleaseSha,
  );
  if (servingRoot !== expectedReleaseRoot) return refused('target-release-not-serving');
  const manifestFile = path.join(expectedReleaseRoot, RUNTIME_MANIFEST_RELATIVE_PATH);
  const manifestSource = await readOptionalFile(manifestFile);
  if (manifestSource === null) return refused('target-manifest-missing');
  const parsedManifest = ProductionRuntimeManifestSchema.safeParse(
    parseJsonOrNull(manifestSource),
  );
  if (!parsedManifest.success) return refused('target-manifest-invalid');
  const manifest = parsedManifest.data;
  if (manifest.releaseSha !== request.targetReleaseSha) {
    return refused('target-manifest-invalid');
  }
  if (sameIdentity(manifest.identity, request.sourceIdentity)) {
    return refused('target-identity-unchanged');
  }
  if (!manifest.repositoryId) return refused('target-repository-missing');
  const targetIdentity = manifest.identity;
  if (
    catalog.deployments.some(
      (entry) =>
        !sameIdentity(entry.identity, request.sourceIdentity) &&
        sameIdentity(entry.identity, targetIdentity),
    )
  ) {
    return refused('target-deployment-exists');
  }

  const sourceRoot = roots.deployments.find((entry) =>
    sameIdentity(entry.identity, request.sourceIdentity),
  );
  if (!sourceRoot) return refused('source-root-ownership-missing');
  if (
    roots.deployments.some(
      (entry) =>
        !sameIdentity(entry.identity, request.sourceIdentity) &&
        (sameIdentity(entry.identity, targetIdentity) ||
          entry.runtimeRoot === request.targetRuntimeRoot),
    )
  ) {
    return refused('target-root-owned');
  }
  if (
    reservations.reservations.some((entry) =>
      sameIdentity(entry.identity, targetIdentity),
    )
  ) {
    return refused('target-reservation-exists');
  }
  const sourceReservations = reservations.reservations.filter((entry) =>
    sameIdentity(entry.identity, request.sourceIdentity),
  );

  const sourceActive = activeManifests.manifests.find((entry) =>
    sameIdentity(entry.identity, request.sourceIdentity),
  );
  if (!sourceActive) return refused('source-active-manifest-missing');
  if (
    activeManifests.manifests.some((entry) =>
      sameIdentity(entry.identity, targetIdentity),
    )
  ) {
    return refused('target-active-manifest-exists');
  }
  if (
    activeManifests.transitions.some((entry) =>
      sameIdentity(entry.identity, request.sourceIdentity),
    )
  ) {
    return refused('source-runtime-transitioned');
  }
  if (
    activeManifests.transitions.some((entry) =>
      sameIdentity(entry.identity, targetIdentity),
    )
  ) {
    return refused('target-runtime-transitioned');
  }

  const manifestSha256 = digestRuntimeManifestSource(manifestSource);
  const journal = await readCutoverJournal(request.targetRuntimeRoot);
  const observationHistory = {
    sourceRuntimeRoot: sourceDeployment.runtimeRoot,
    throughCursor: journal.at(-1)?.cursor ?? null,
  };
  /*
   * The source's history keeps its releases, but not as the target's: each one
   * that is not the serving target release carries the identity it was sealed
   * under. A row an earlier cutover already marked keeps its own mark.
   */
  const sourceReleases = sourceDeployment.releases
    .filter((release) => release.releaseSha !== manifest.releaseSha)
    .map((release) => ({
      ...release,
      identity: release.identity ?? request.sourceIdentity,
    }));
  const previewFacts = {
    request,
    journalDigest: digest(journal),
    observationHistory,
    source: {
      catalogRevision: catalog.revision,
      catalogSha256: digest(catalog),
      rootRevision: roots.revision,
      rootsSha256: digest(roots),
      reservationRevision: reservations.revision,
      reservationsSha256: digest(reservations),
      activeRegistrySha256: digest(activeManifests),
    },
    target: {
      identity: targetIdentity,
      repositoryId: manifest.repositoryId,
      runtimeRoot: request.targetRuntimeRoot,
      releaseSha: manifest.releaseSha,
      manifestSha256,
      targets: manifest.targets.length,
      routes: manifest.routes.length,
      reservations: sourceReservations.length,
      releasesBeforeCutover: sourceReleases.map((release) => release.releaseSha).sort(),
    },
  };
  const preview = HostAppsIdentityCutoverPreviewSchema.parse({
    schema: 'host-apps-identity-cutover-preview/v1',
    status: 'ready',
    request,
    digest: digest(previewFacts),
    source: {
      catalogRevision: catalog.revision,
      rootRevision: roots.revision,
      reservationRevision: reservations.revision,
      activeRegistrySha256: previewFacts.source.activeRegistrySha256,
    },
    target: previewFacts.target,
  });
  if (preview.status !== 'ready') throw new Error('identity-cutover-preview-invalid');
  const now = input.now().toISOString();
  const releases = [
    ...sourceReleases,
    { releaseSha: manifest.releaseSha, targets: manifest.targets },
  ].sort((left, right) => left.releaseSha.localeCompare(right.releaseSha));
  const deployments = catalog.deployments
    .filter((entry) => !sameIdentity(entry.identity, request.sourceIdentity))
    .concat({
      identity: targetIdentity,
      repositoryId: manifest.repositoryId,
      runtimeRoot: request.targetRuntimeRoot,
      targets: manifest.targets,
      routes: manifest.routes,
      releases,
      ownedSystemdTargets: [
        ...sourceDeployment.ownedSystemdTargets,
        ...manifest.targets.flatMap((target) =>
          target.kind === 'systemd' ? [{ id: target.id, unit: target.unit }] : [],
        ),
      ]
        .filter(
          (target, index, values) =>
            values.findIndex((candidate) => candidate.unit === target.unit) === index,
        )
        .sort((left, right) => left.unit.localeCompare(right.unit)),
      registeredAt: now,
    })
    .sort((left, right) =>
      canonicalJson(left.identity).localeCompare(canonicalJson(right.identity)),
    );
  const nextCatalog: HostAppsCatalog = HostAppsCatalogSchema.parse({
    ...catalog,
    revision: catalog.revision + 1,
    deployments,
  });
  const nextRoots = DeploymentRootRegistrySchema.parse({
    ...roots,
    revision: roots.revision + 1,
    deployments: roots.deployments
      .filter((entry) => !sameIdentity(entry.identity, request.sourceIdentity))
      .concat({
        identity: targetIdentity,
        runtimeRoot: request.targetRuntimeRoot,
        origin: 'declared',
        assignedAt: now,
      })
      .sort((left, right) =>
        canonicalJson(left.identity).localeCompare(canonicalJson(right.identity)),
      ),
  });
  const nextReservations = DeploymentReservationRegistrySchema.parse({
    ...reservations,
    revision: reservations.revision + 1,
    reservations: reservations.reservations
      .map((entry) =>
        sameIdentity(entry.identity, request.sourceIdentity)
          ? { ...entry, identity: targetIdentity }
          : entry,
      )
      .sort(
        (left, right) =>
          canonicalJson(left.identity).localeCompare(canonicalJson(right.identity)) ||
          left.variable.localeCompare(right.variable),
      ),
  });
  const nextActiveManifests = ReadableActiveRuntimeManifestSetSchema.parse({
    ...activeManifests,
    manifests: activeManifests.manifests
      .filter((entry) => !sameIdentity(entry.identity, request.sourceIdentity))
      .concat(
        ActiveRuntimeManifestEntrySchema.parse({
          identity: targetIdentity,
          releaseSha: manifest.releaseSha,
          manifestSha256,
          activatedAt: now,
          activationSet: null,
          rollbackReleaseSha: null,
        }),
      )
      .sort((left, right) =>
        canonicalJson(left.identity).localeCompare(canonicalJson(right.identity)),
      ),
  });
  return {
    preview,
    catalog: nextCatalog,
    roots: nextRoots,
    reservations: nextReservations,
    activeManifests: nextActiveManifests,
    observationHistory,
  };
}
