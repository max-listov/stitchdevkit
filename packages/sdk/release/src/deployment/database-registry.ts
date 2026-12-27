import path from 'node:path';
import {
  createManagedFileBoundary,
  ManagedFileError,
  writeFileAtomic,
} from 'stitchkit/files';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import type { ReleaseObservationIdentity } from '../contract/observation.ts';
import {
  type DeploymentDatabaseEntry,
  type DeploymentDatabaseRegistry,
  DeploymentDatabaseRegistrySchema,
} from './database-contract.ts';

const EMPTY: DeploymentDatabaseRegistry = {
  schema: 'deployment-databases/v2',
  revision: 0,
  entries: [],
};

export function deploymentDatabaseRegistryFile(stateRoot: string): string {
  return path.join(stateRoot, 'deployment-databases.json');
}

export async function readDeploymentDatabases(
  stateRoot: string,
): Promise<DeploymentDatabaseRegistry> {
  const boundary = await createManagedFileBoundary({
    root: stateRoot,
    maxReadBytes: 64 * 1024 * 1024,
  });
  let raw: string;
  try {
    const source = await boundary.read('deployment-databases.json', {
      rejectSymlinks: true,
      singleLink: true,
      stable: true,
    });
    raw = new TextDecoder('utf-8', { fatal: true }).decode(source.bytes);
  } catch (error) {
    if (error instanceof ManagedFileError && error.code === 'FILE_NOT_FOUND')
      return EMPTY;
    throw error;
  }
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch (cause) {
    throw new Error('deployment-database-registry-corrupt', { cause });
  }
  const parsed = DeploymentDatabaseRegistrySchema.safeParse(decoded);
  if (!parsed.success)
    throw new Error('deployment-database-registry-corrupt', { cause: parsed.error });
  return parsed.data;
}

export function entryFor(
  registry: DeploymentDatabaseRegistry,
  identity: ReleaseObservationIdentity,
): DeploymentDatabaseEntry | undefined {
  const key = canonicalJson(identity);
  return registry.entries.find((entry) => canonicalJson(entry.identity) === key);
}

export async function writeEntries(
  stateRoot: string,
  registry: DeploymentDatabaseRegistry,
  entries: readonly DeploymentDatabaseEntry[],
): Promise<void> {
  await publish(stateRoot, {
    ...registry,
    revision: registry.revision + 1,
    entries: [...entries].sort((left, right) =>
      canonicalJson(left.identity).localeCompare(canonicalJson(right.identity)),
    ),
  });
}

export async function replaceEntry(
  stateRoot: string,
  registry: DeploymentDatabaseRegistry,
  identity: ReleaseObservationIdentity,
  next: DeploymentDatabaseEntry | null,
): Promise<void> {
  const key = canonicalJson(identity);
  const others = registry.entries.filter(
    (entry) => canonicalJson(entry.identity) !== key,
  );
  await writeEntries(stateRoot, registry, next ? [...others, next] : others);
}

async function publish(
  stateRoot: string,
  registry: DeploymentDatabaseRegistry,
): Promise<void> {
  const next = DeploymentDatabaseRegistrySchema.parse(registry);
  await mkdirExactMode(stateRoot, { mode: 0o750, recursive: true });
  const target = deploymentDatabaseRegistryFile(stateRoot);
  await writeFileAtomic(target, `${JSON.stringify(next, null, 2)}\n`, {
    mode: 0o640,
    durability: 'directory',
  });
}
