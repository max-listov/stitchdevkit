import type { OutputPreviousBuildAssetDigest } from '../contract/previous-build-assets-contract.ts';
import type { ProductionRuntimeManifest } from '../contract/runtime-manifest.ts';
import {
  type ProductPublication,
  productOutputForProcess,
} from '../product/product-release-contract.ts';
import type { HostAppRow, HostAppsCatalog } from './contract.ts';
import { deploymentKey } from './row-projection.ts';

/** Verified built/served output digest pairs keyed by `reconciledProductOutputKey`. */
export type ReconciledProductOutputs = ReadonlyMap<
  string,
  Readonly<Record<string, OutputPreviousBuildAssetDigest>>
>;

/** Scopes reconciled digests to one deployment identity and release root to prevent cross-row spoofing. */
export function reconciledProductOutputKey(
  identity: HostAppRow['identity'],
  releaseRoot: string,
): string {
  return `${deploymentKey(identity)}\0${releaseRoot}`;
}

export type MatchedProductReleaseTarget =
  | {
      readonly kind: 'static';
      readonly manifest: ProductionRuntimeManifest;
      readonly publication: ProductPublication;
    }
  | {
      readonly kind: 'process';
      readonly manifest: ProductionRuntimeManifest;
      readonly publication: ProductPublication;
      readonly processName: string | undefined;
      readonly binding: NonNullable<HostAppRow['binding']> & { status: 'verified' };
      readonly outputs: ReadonlyArray<[string, string]>;
    };

/** Locates the active manifest and target binding a running row must agree with, or `null`. */
export function findProductReleaseTarget(
  row: HostAppRow,
  manifests: readonly ProductionRuntimeManifest[],
): MatchedProductReleaseTarget | null {
  if (row.state !== 'running') return null;
  const manifest = manifests.find(
    (entry) =>
      entry.identity.projectId === row.identity.projectId &&
      entry.identity.deploymentId === row.identity.deploymentId &&
      entry.identity.environment === row.identity.environment &&
      entry.releaseSha === row.activeReleaseSha,
  );
  const publication = manifest?.productRelease;
  if (!manifest || !publication) return null;
  const target = manifest.targets.find((entry) => entry.id === row.identity.targetId);
  if (target?.kind === 'static' && row.contract === 'static') {
    return { kind: 'static', manifest, publication };
  }
  const binding = row.binding;
  if (binding?.status !== 'verified') return null;
  const processName =
    target?.kind === 'systemd'
      ? (target.operator?.process ?? target.id)
      : target?.kind === 'docker'
        ? target.containerName
        : undefined;
  return {
    kind: 'process',
    manifest,
    publication,
    processName,
    binding: { ...binding, status: 'verified' },
    outputs: Object.entries(binding.outputs),
  };
}

/** A version follows the observed release link for static files and exact bindings for processes. */
export function withHostAppProductRelease(
  row: HostAppRow,
  manifests: readonly ProductionRuntimeManifest[],
  reconciledOutputs?: ReconciledProductOutputs,
): HostAppRow {
  const matchedTarget = findProductReleaseTarget(row, manifests);
  if (!matchedTarget) return row;
  if (matchedTarget.kind === 'static') {
    return row.releaseSha === matchedTarget.manifest.releaseSha
      ? { ...row, productRelease: matchedTarget.publication.release }
      : row;
  }
  const { publication, processName, binding, outputs } = matchedTarget;
  const reconciledForRoot = reconciledOutputs?.get(
    reconciledProductOutputKey(row.identity, binding.releaseRoot),
  );
  let mismatch =
    processName === undefined
      ? 'runtime-process-not-declared'
      : outputs.length === 0
        ? 'binding-outputs-empty'
        : 'artifact-not-published';
  const matched =
    processName !== undefined &&
    outputs.length > 0 &&
    publication.artifacts.some((artifact) => {
      for (const [output, digest] of outputs) {
        const evidence = productOutputForProcess(artifact.outputs, output, processName);
        if (evidence === undefined) {
          mismatch = `output-not-published:${processName}:${output}`;
          return false;
        }
        if (evidence.sha !== binding.releaseSha) {
          mismatch = `source-sha-mismatch:${processName}:${output}`;
          return false;
        }
        if (evidence.digest !== digest) {
          const reconciled =
            reconciledForRoot !== undefined && Object.hasOwn(reconciledForRoot, output)
              ? reconciledForRoot[output]
              : undefined;
          if (
            reconciled === undefined ||
            reconciled.servedDigest !== digest ||
            reconciled.builtDigest !== evidence.digest
          ) {
            mismatch = `output-digest-mismatch:${processName}:${output}`;
            return false;
          }
        }
      }
      return true;
    });
  return matched
    ? { ...row, productRelease: publication.release }
    : {
        ...row,
        state: 'degraded',
        incident: `product-release-binding-mismatch:${mismatch}`,
      };
}

export function describeHostAppRelease(row: HostAppRow): string {
  const sha = row.releaseSha === '0'.repeat(40) ? 'unbound' : row.releaseSha.slice(0, 10);
  return row.productRelease ? `${row.productRelease.version} (${sha})` : sha;
}

/** Read repository keys once and use the same deployment identity to enrich every target row. */
export function catalogRepositoryKeys(
  catalog: HostAppsCatalog,
): ReadonlyMap<string, string> {
  const repositories = new Map<string, string>();
  for (const { identity, repositoryId } of catalog.deployments) {
    if (repositoryId !== undefined)
      repositories.set(deploymentKey(identity), repositoryId);
  }
  return repositories;
}

/**
 * Which repository the row's process belongs to, said by the deployment.
 *
 * A row carries the target's identity, and that identity names the release's
 * project — not a repository, which is what a reader joining processes to
 * products actually needs. It used to be supplied by the reader instead, as a
 * hand-kept map from project name to repository key, beside a second one from
 * process name to project; two dictionaries maintained by hand for machines their
 * repository does not own, and they had already drifted apart.
 *
 * Absent rather than guessed when the deployment predates the field: a row with
 * no key says the node has not been told, which a reader can act on, while a key
 * reconstructed from the project name would be the dictionary again with nobody
 * maintaining it.
 */
export function withHostAppRepository(
  row: HostAppRow,
  repositories: ReadonlyMap<string, string>,
): HostAppRow {
  const repositoryId = repositories.get(deploymentKey(row.identity));
  return repositoryId === undefined ? row : { ...row, repositoryId };
}
