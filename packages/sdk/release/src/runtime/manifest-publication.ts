import { canonicalJson } from '../../../src/canonical-serialization.ts';
import {
  ActiveRuntimeManifestEntrySchema,
  type ActiveRuntimeManifestSet,
  ReadableActiveRuntimeManifestSetSchema,
} from '../contract/active-runtime-manifest.ts';
import type { PlacementNotApplicable } from '../contract/placement-applicability.ts';
import type { ReleaseProject } from '../contract/project.ts';
import type { ReleaseLayout } from '../engine/layout.ts';
import { readReleaseMetadata } from '../engine/metadata.ts';
import {
  hostAppsCatalogFileFor,
  readHostAppsCatalog,
  registerHostAppsDeployment,
} from '../host-apps/catalog.ts';
import type { DeclaredPlacement } from '../release/passport-read.ts';
import {
  assertProductionRuntimeManifestForActivation,
  readProductionRuntimeManifestSource,
} from './manifest.ts';
import {
  digestRuntimeManifestSource,
  readActiveRuntimeManifestSet,
  withRuntimeManifestRegistryLock,
  writeActiveRuntimeManifestSetUnderLock,
} from './manifest-registry.ts';

export async function publishActiveRuntimeManifest(input: {
  layout: ReleaseLayout;
  project: ReleaseProject;
  /**
   * What the registry said before this release began. Required, and not
   * defaulted to the release lineage: `null` is a real answer — nothing has
   * been published for this deployment yet — and a default would read it as
   * "the caller said nothing" and substitute a sha that means something else.
   */
  expectedActiveReleaseSha: string | null;
  /** The released repository's key, resolved by the caller from the prepared tree. */
  repositoryId: string;
  /** Its placements, from the same passport and the same tree. */
  placements: readonly DeclaredPlacement[];
  /** What the same passport declares absent. */
  notApplicable: PlacementNotApplicable;
  /** The ports the node issued this deployment. */
  issuedPorts: Readonly<Record<string, string>> | undefined;
  activatedAt?: string;
  nodeStateRoot?: string | undefined;
  /** `'retained'` during rollback: verifies the retained release's own sealed manifest and artifacts. */
  mode?: 'candidate' | 'retained';
}): Promise<ActiveRuntimeManifestSet | null> {
  const metadata = await readReleaseMetadata(input.layout);
  return withRuntimeManifestRegistryLock(input.layout.runtimeRoot, async () => {
    // Re-read immutable evidence under the same lock cleanup uses before deletion.
    const manifest = await assertProductionRuntimeManifestForActivation({
      ...input,
      previousSha: metadata.previousSha,
    });
    if (!manifest) return null;
    const current = await readActiveRuntimeManifestSet(input.layout.runtimeRoot);
    const identityKey = canonicalJson(manifest.identity);
    const transitioned = current.transitions.find(
      (entry) => canonicalJson(entry.identity) === identityKey,
    );
    if (transitioned) {
      throw new Error(
        `Runtime manifest identity is ${transitioned.state}; stale publication refused`,
      );
    }
    const active = current.manifests.find(
      (entry) => canonicalJson(entry.identity) === identityKey,
    );
    /*
     * From the artifact, not from the object parsed out of it: the reader
     * digests the bytes too, and two sides that derive one value differently
     * eventually disagree — this pair already did, one schema default apart.
     */
    const source = await readProductionRuntimeManifestSource(input.layout);
    if (source === null) {
      throw new Error('Prepared release is missing its production runtime manifest');
    }
    const digest = digestRuntimeManifestSource(source);
    const catalogFile = input.project.hostApps?.enabled
      ? hostAppsCatalogFileFor({ nodeStateRoot: input.nodeStateRoot, manifest })
      : null;
    if (active?.releaseSha === manifest.releaseSha) {
      if (active.manifestSha256 !== digest)
        throw new Error(
          'Active runtime manifest digest conflicts with retained artifact',
        );
      /*
       * The registry already accepted this release, but the catalog is a derived
       * index that can be lost on its own. Publishing the same SHA again is how a
       * rebuild brings its row back, from the accepted manifest; a row that is
       * already there and names this release is left as it is.
       */
      if (catalogFile) {
        const row = (await readHostAppsCatalog(catalogFile)).deployments.find(
          (entry) => canonicalJson(entry.identity) === identityKey,
        );
        if (row?.releaseSha !== manifest.releaseSha)
          await registerHostAppsDeployment({
            catalogFile,
            runtimeRoot: input.layout.runtimeRoot,
            manifest,
            registeredAt: input.activatedAt,
          });
      }
      return current;
    }
    const expected = input.expectedActiveReleaseSha;
    if (active && active.releaseSha !== expected) {
      throw new Error(
        `Active runtime manifest changed concurrently: expected ${expected ?? 'absent'}, found ${active.releaseSha}`,
      );
    }
    const manifests = current.manifests.filter(
      (entry) => canonicalJson(entry.identity) !== identityKey,
    );
    manifests.push(
      ActiveRuntimeManifestEntrySchema.parse({
        identity: manifest.identity,
        releaseSha: manifest.releaseSha,
        manifestSha256: digest,
        activatedAt: input.activatedAt ?? new Date().toISOString(),
        activationSet: metadata.processActivation?.activationSet ?? null,
        rollbackReleaseSha:
          active?.releaseSha ?? manifest.rollbackIdentity?.releaseSha ?? null,
      }),
    );
    manifests.sort((left, right) =>
      canonicalJson(left.identity).localeCompare(canonicalJson(right.identity)),
    );
    const next = ReadableActiveRuntimeManifestSetSchema.parse({
      ...current,
      manifests,
    });
    if (catalogFile) {
      // Register the trusted root before publication. The host catalog is only an
      // aggregation index; the project registry below remains activation authority.
      await registerHostAppsDeployment({
        catalogFile,
        runtimeRoot: input.layout.runtimeRoot,
        manifest,
        registeredAt: input.activatedAt,
      });
    }
    await writeActiveRuntimeManifestSetUnderLock(input.layout.runtimeRoot, next);
    return next;
  });
}
