import path from 'node:path';

/**
 * Where a node keeps its registry of deployment roots. The path has a module of its own, because a
 * reader that only names the file does not need the registry's schema and lock.
 */
export function deploymentRootRegistryFile(stateRoot: string): string {
  return path.join(stateRoot, 'deployment-roots.json');
}

/**
 * Where a node puts deployments it was not told about.
 *
 * A default, not a law: the node says where its own runtime lives, and a node
 * that says nothing lands on the conventional place. It was previously the only
 * possible answer, which made every issued root a statement about one machine's
 * layout written into generic code.
 */
export const DEFAULT_ISSUED_DEPLOYMENT_BASE = '/srv';
