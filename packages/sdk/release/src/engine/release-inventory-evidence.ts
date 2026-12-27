import { lstat, readFile, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing, presenceOf, readDirentsOrEmpty } from '../../../src/fs-presence.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { CleanupReleaseInventoryEvidenceSchema } from './cleanup-schema.ts';

export const ReleaseServingInventoryEvidenceSchema = z
  .object({
    schema: z.literal('release-serving-inventory/v1'),
    artifactId: GitShaSchema,
    sourceIntentSha: GitShaSchema,
    observedAt: UtcInstantSchema,
    inventory: CleanupReleaseInventoryEvidenceSchema,
  })
  .superRefine((value, context) => {
    if (value.inventory.artifactId !== value.artifactId) {
      context.addIssue({
        code: 'custom',
        path: ['inventory', 'artifactId'],
        message: 'inventory artifact must match the indexed release',
      });
    }
  });

type ReleaseServingInventoryEvidence = z.infer<
  typeof ReleaseServingInventoryEvidenceSchema
>;

interface ReleaseServingInventoryStore {
  runtimeRoot: string;
  releasesRoot: string;
}

interface PublishReleaseServingInventoriesInput extends ReleaseServingInventoryStore {
  sourceIntentSha: string;
  observedAt: string;
  inventories: readonly z.infer<typeof CleanupReleaseInventoryEvidenceSchema>[];
}

function releaseServingInventoryRoot(runtimeRoot: string): string {
  return path.join(runtimeRoot, 'state/runtime/inventory/releases');
}

export function releaseServingInventoryPath(
  runtimeRoot: string,
  artifactId: string,
): string {
  return path.join(releaseServingInventoryRoot(runtimeRoot), `${artifactId}.json`);
}

export async function readReleaseServingInventory(
  runtimeRoot: string,
  artifactId: string,
): Promise<ReleaseServingInventoryEvidence | null> {
  const raw = await readFile(
    releaseServingInventoryPath(runtimeRoot, artifactId),
    'utf8',
  ).catch((error: NodeJS.ErrnoException) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (raw === null) return null;
  const parsed = ReleaseServingInventoryEvidenceSchema.safeParse(JSON.parse(raw));
  if (!parsed.success || parsed.data.artifactId !== artifactId) return null;
  return parsed.data;
}

const ReleaseIdentityShape = z.object({ sha: GitShaSchema }).loose();

/**
 * Whether the release root an inventory indexes is still that release.
 *
 * An index is derived data, and it is dropped when its release is gone, replaced by a link,
 * or identifies as another sha. Each of those is an answer the filesystem gave. A root that
 * cannot be inspected (permissions, I/O) gave none: the index is neither written nor
 * deleted on a guess, and the caller is told so.
 */
async function releaseRootStanding(
  releasesRoot: string,
  artifactId: string,
): Promise<{ status: 'serving' | 'gone' } | { status: 'unavailable'; cause: unknown }> {
  const releaseRoot = path.join(releasesRoot, artifactId);
  const status = await presenceOf(() => lstat(releaseRoot));
  if (status.status === 'unavailable') return status;
  if (
    status.status === 'absent' ||
    !status.value.isDirectory() ||
    status.value.isSymbolicLink()
  )
    return { status: 'gone' };
  const resolved = await presenceOf(() => realpath(releaseRoot));
  if (resolved.status === 'unavailable') return resolved;
  if (resolved.status === 'absent' || resolved.value !== path.resolve(releaseRoot))
    return { status: 'gone' };
  const identity = await presenceOf(async () =>
    ReleaseIdentityShape.parse(
      JSON.parse(await readFile(path.join(releaseRoot, '.release.json'), 'utf8')),
    ),
  );
  /* An identity that does not parse is a root that is not this release; one that cannot be read is unknown. */
  if (identity.status === 'unavailable' && !isParseFailure(identity.cause))
    return identity;
  return identity.status === 'ok' && identity.value.sha === artifactId
    ? { status: 'serving' }
    : { status: 'gone' };
}

function isParseFailure(cause: unknown): boolean {
  return cause instanceof SyntaxError || cause instanceof z.ZodError;
}

export async function publishReleaseServingInventories(
  input: PublishReleaseServingInventoriesInput,
): Promise<void> {
  const root = releaseServingInventoryRoot(input.runtimeRoot);
  await mkdirExactMode(root, { mode: 0o750, recursive: true });
  for (const inventory of input.inventories) {
    const standing = await releaseRootStanding(input.releasesRoot, inventory.artifactId);
    if (standing.status === 'unavailable') {
      console.error(
        `release-inventory-unavailable: ${inventory.artifactId} cannot be inspected, its index is left as it is`,
        standing.cause,
      );
      continue;
    }
    if (standing.status === 'gone') {
      await unlink(
        releaseServingInventoryPath(input.runtimeRoot, inventory.artifactId),
      ).catch((error: unknown) => {
        if (!isMissing(error)) throw error;
      });
      continue;
    }
    const evidence = ReleaseServingInventoryEvidenceSchema.parse({
      schema: 'release-serving-inventory/v1',
      artifactId: inventory.artifactId,
      sourceIntentSha: input.sourceIntentSha,
      observedAt: input.observedAt,
      inventory,
    });
    const target = releaseServingInventoryPath(input.runtimeRoot, inventory.artifactId);
    await writeFileAtomic(target, `${JSON.stringify(evidence, null, 2)}\n`, {
      mode: 0o640,
    });
  }
}

export async function pruneReleaseServingInventories(
  input: ReleaseServingInventoryStore,
): Promise<number> {
  const root = releaseServingInventoryRoot(input.runtimeRoot);
  const entries = await readDirentsOrEmpty(root);
  let removed = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !/^[0-9a-f]{40}\.json$/u.test(entry.name)) continue;
    const artifactId = entry.name.slice(0, -'.json'.length);
    const standing = await releaseRootStanding(input.releasesRoot, artifactId);
    if (standing.status === 'unavailable') {
      console.error(
        `release-inventory-unavailable: ${artifactId} cannot be inspected, its index is kept`,
        standing.cause,
      );
      continue;
    }
    if (standing.status === 'serving') continue;
    await unlink(path.join(root, entry.name));
    removed += 1;
  }
  return removed;
}
