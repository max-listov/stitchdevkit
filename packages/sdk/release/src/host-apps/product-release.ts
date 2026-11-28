import type { ProductionRuntimeManifest } from '../contract/runtime-manifest.ts';
import { productOutputForProcess } from '../product/product-release-contract.ts';
import type { HostAppRow, HostAppsCatalog } from './contract.ts';
import { deploymentKey } from './row-projection.ts';

/** A version follows the observed release link for static files and exact bindings for processes. */
export function withHostAppProductRelease(
  row: HostAppRow,
  manifests: ProductionRuntimeManifest[],
): HostAppRow {
  if (row.state !== 'running') return row;
  const manifest = manifests.find(
    (entry) =>
      entry.identity.projectId === row.identity.projectId &&
      entry.identity.deploymentId === row.identity.deploymentId &&
      entry.identity.environment === row.identity.environment &&
      entry.releaseSha === row.activeReleaseSha,
  );
  const publication = manifest?.productRelease;
  if (!publication) return row;
  const target = manifest.targets.find((entry) => entry.id === row.identity.targetId);
  if (target?.kind === 'static' && row.contract === 'static') {
    return row.releaseSha === manifest.releaseSha
      ? { ...row, productRelease: publication.release }
      : row;
  }
  if (row.binding?.status !== 'verified') return row;
  const processName =
    target?.kind === 'pm2'
      ? target.processName
      : target?.kind === 'systemd'
        ? (target.operator?.process ?? target.id)
        : target?.kind === 'docker'
          ? target.containerName
          : undefined;
  const binding = row.binding;
  const outputs = Object.entries(binding.outputs);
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
          mismatch = `output-digest-mismatch:${processName}:${output}`;
          return false;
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
