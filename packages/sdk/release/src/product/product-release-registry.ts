import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { durableFiles } from '../../../src/durable-file.ts';
import { canonicalJsonForRelease } from '../release/canonical-json-refusal.ts';
import { ReleaseUnitKeySchema } from '../release/unit-contract.ts';
import { withKernelFileLock } from '../system/kernel-file-lock.ts';
import {
  assertProductImpact,
  type ProductArtifact,
  type ProductPublication,
  ProductPublicationSchema,
  type ProductRelease,
  ProductReleaseSchema,
} from './product-release-contract.ts';
import {
  compareProductVersions,
  ProductVersionSchema,
  productVersionStrategyKey,
} from './product-version.ts';

const UnverifiedProductTargetSchema = z.strictObject({
  unitId: ReleaseUnitKeySchema,
  version: ProductVersionSchema,
  target: ReleaseUnitKeySchema,
});
type UnverifiedProductTarget = z.infer<typeof UnverifiedProductTargetSchema>;

const RegistrySchema = z
  .strictObject({
    schema: z.literal('product-release-registry/v1'),
    publications: z.array(ProductPublicationSchema),
    unverifiedTargets: z.array(UnverifiedProductTargetSchema).optional(),
  })
  .superRefine((value, context) => {
    const keys = value.publications.map(
      ({ release }) => `${release.unit.id}@${release.version}`,
    );
    if (new Set(keys).size !== keys.length)
      context.addIssue({ code: 'custom', message: 'duplicate product version' });
  });

function sameUnverifiedTarget(
  entry: UnverifiedProductTarget,
  target: { unitId: string; version: string; target: string },
): boolean {
  return (
    entry.unitId === target.unitId &&
    entry.version === target.version &&
    entry.target === target.target
  );
}

function serializeProductReleaseRegistry(
  publications: readonly ProductPublication[],
  unverifiedTargets: readonly UnverifiedProductTarget[],
): string {
  const body =
    unverifiedTargets.length > 0
      ? {
          schema: 'product-release-registry/v1',
          publications,
          unverifiedTargets,
        }
      : {
          schema: 'product-release-registry/v1',
          publications,
        };
  return `${canonicalJsonForRelease(body, { subject: 'product-release-registry' })}\n`;
}

export async function readProductReleaseRegistryState(file: string): Promise<
  | {
      status: 'ok';
      publications: ProductPublication[];
      unverifiedTargets: UnverifiedProductTarget[];
    }
  | { status: 'unknown'; reason: string }
> {
  try {
    const registry = RegistrySchema.parse(JSON.parse(await readFile(file, 'utf8')));
    return {
      status: 'ok',
      publications: registry.publications,
      unverifiedTargets: registry.unverifiedTargets ?? [],
    };
  } catch (error) {
    return {
      status: 'unknown',
      reason: `product-registry-unavailable: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export async function readProductReleaseRegistry(
  file: string,
): Promise<
  | { status: 'ok'; publications: ProductPublication[] }
  | { status: 'unknown'; reason: string }
> {
  const state = await readProductReleaseRegistryState(file);
  if (state.status === 'unknown') return state;
  return { status: 'ok', publications: state.publications };
}

/**
 * The node script that hands the operator each published version by the SHA it
 * was released from, without sending the registry itself.
 *
 * The registry's bulk is its artifacts; a consumer of the versions needs one
 * `sha → version` pair per publication. Sending the whole file put that bulk on
 * the wire and made the read's cost — and a fixed diagnostic budget — depend on
 * how many releases the node has ever published, which is why a growing registry
 * could stop a transition from being delivered. The projection's size is a
 * function of the publication count, not of the file. `Bun.argv[1]` is the
 * registry path, the same convention as the serving-composition projection.
 */
export const PRODUCT_VERSIONS_PROJECTION = `
const registry = await Bun.file(Bun.argv[1]).json();
const versions = {};
for (const { release } of registry.publications) versions[release.identity.sha] = release.version;
console.log(JSON.stringify(versions));
`;

/** The projection's answer, parsed back into the map the transition reads. */
export function productVersionsBySha(text: string): Map<string, string> {
  return new Map(
    Object.entries(z.record(z.string(), z.string()).parse(JSON.parse(text))),
  );
}

/** Explicit provisioning, never a side effect of a read or preflight. */
export async function initializeProductReleaseRegistry(file: string): Promise<void> {
  await durableFiles.create(
    `${JSON.stringify({ schema: 'product-release-registry/v1', publications: [] })}\n`,
    file,
  );
}

export function assertSameProductRelease(
  previous: ProductRelease,
  candidate: ProductRelease,
): void {
  if (canonicalJson(previous) !== canonicalJson(candidate)) {
    throw new Error(
      `product-version-already-published: ${candidate.unit.id}@${candidate.version}; source, inputs or declaration differ`,
    );
  }
}

/** Atomic per-version publication; the journal remains the existing publication lane. */
export async function publishProductRelease(input: {
  registryFile: string;
  release: ProductRelease;
  artifact: ProductArtifact;
  provisional?: boolean;
}): Promise<ProductPublication> {
  const release = ProductReleaseSchema.parse(input.release);
  const proposed = ProductPublicationSchema.parse({
    release,
    artifacts: [input.artifact],
    publishedAt: new Date().toISOString(),
  });
  const targetRef = UnverifiedProductTargetSchema.parse({
    unitId: release.unit.id,
    version: release.version,
    target: input.artifact.target,
  });
  const provisional = input.provisional === true;
  return withKernelFileLock(`${input.registryFile}.lock`, async () => {
    const registry = await readProductReleaseRegistryState(input.registryFile);
    if (registry.status === 'unknown') throw new Error(registry.reason);
    const targetIsUnverified = registry.unverifiedTargets.some((entry) =>
      sameUnverifiedTarget(entry, targetRef),
    );
    const existing = registry.publications.find(
      (entry) =>
        entry.release.unit.id === release.unit.id &&
        entry.release.version === release.version,
    );
    if (existing) {
      assertSameProductRelease(existing.release, release);
      const artifact = existing.artifacts.find(
        (entry) => entry.target === input.artifact.target,
      );
      if (artifact) {
        if (canonicalJson(artifact) !== canonicalJson(input.artifact)) {
          if (provisional && targetIsUnverified) {
            const updated = ProductPublicationSchema.parse({
              ...existing,
              artifacts: existing.artifacts.map((entry) =>
                entry.target === input.artifact.target ? input.artifact : entry,
              ),
              publishedAt: proposed.publishedAt,
            });
            const publications = registry.publications.map((entry) =>
              entry === existing ? updated : entry,
            );
            await durableFiles.replace(
              serializeProductReleaseRegistry(publications, registry.unverifiedTargets),
              input.registryFile,
            );
            return updated;
          }
          throw new Error(
            `product-artifact-conflict: ${input.artifact.target} — ${release.unit.id}@${release.version} (${release.identity.sha.slice(0, 8)}) is already verified and immutable; return its release notes to ## Unreleased and publish a new version`,
          );
        }
        if (!provisional && targetIsUnverified) {
          const remaining = registry.unverifiedTargets.filter(
            (entry) => !sameUnverifiedTarget(entry, targetRef),
          );
          await durableFiles.replace(
            serializeProductReleaseRegistry(registry.publications, remaining),
            input.registryFile,
          );
          return existing;
        }
        // A previous installation may have succeeded while its directory sync failed.
        await durableFiles.sync(input.registryFile);
        return existing;
      }
    }
    if (!existing) {
      const own = registry.publications.filter(
        (entry) => entry.release.unit.id === release.unit.id,
      );
      if (
        own.some(
          (entry) =>
            productVersionStrategyKey(entry.release.unit.versionStrategy) !==
            productVersionStrategyKey(release.unit.versionStrategy),
        )
      ) {
        throw new Error('product-version-strategy-conflict');
      }
      const previous = own.sort((a, b) =>
        compareProductVersions(
          b.release.version,
          a.release.version,
          release.unit.versionStrategy,
        ),
      )[0];
      if (previous) assertProductImpact(previous.release.version, release);
    }
    const publication = existing
      ? ProductPublicationSchema.parse({
          ...existing,
          artifacts: [...existing.artifacts, ...proposed.artifacts],
        })
      : proposed;
    const publications = existing
      ? registry.publications.map((entry) => (entry === existing ? publication : entry))
      : [...registry.publications, publication];
    const unverifiedTargets =
      provisional && !targetIsUnverified
        ? [...registry.unverifiedTargets, targetRef]
        : registry.unverifiedTargets;
    await durableFiles.replace(
      serializeProductReleaseRegistry(publications, unverifiedTargets),
      input.registryFile,
    );
    return publication;
  });
}

/** Seal a provisionally published target once its activation has been verified. */
export async function sealProductReleaseTarget(input: {
  registryFile: string;
  unitId: string;
  version: string;
  target: string;
}): Promise<void> {
  return withKernelFileLock(`${input.registryFile}.lock`, async () => {
    const registry = await readProductReleaseRegistryState(input.registryFile);
    if (registry.status === 'unknown') throw new Error(registry.reason);
    const remaining = registry.unverifiedTargets.filter(
      (entry) => !sameUnverifiedTarget(entry, input),
    );
    if (remaining.length === registry.unverifiedTargets.length) return;
    await durableFiles.replace(
      serializeProductReleaseRegistry(registry.publications, remaining),
      input.registryFile,
    );
  });
}

/** Remove an unverified target publication; verified targets are never retracted. */
export async function retractUnverifiedProductTarget(input: {
  registryFile: string;
  unitId: string;
  version: string;
  target: string;
}): Promise<boolean> {
  return withKernelFileLock(`${input.registryFile}.lock`, async () => {
    const registry = await readProductReleaseRegistryState(input.registryFile);
    if (registry.status === 'unknown') throw new Error(registry.reason);
    const isUnverified = registry.unverifiedTargets.some((entry) =>
      sameUnverifiedTarget(entry, input),
    );
    if (!isUnverified) return false;
    const remainingTargets = registry.unverifiedTargets.filter(
      (entry) => !sameUnverifiedTarget(entry, input),
    );
    const publications = registry.publications.flatMap((entry) => {
      if (
        entry.release.unit.id !== input.unitId ||
        entry.release.version !== input.version
      ) {
        return [entry];
      }
      const artifacts = entry.artifacts.filter(
        (artifact) => artifact.target !== input.target,
      );
      if (artifacts.length === 0) return [];
      return [ProductPublicationSchema.parse({ ...entry, artifacts })];
    });
    await durableFiles.replace(
      serializeProductReleaseRegistry(publications, remainingTargets),
      input.registryFile,
    );
    return true;
  });
}
