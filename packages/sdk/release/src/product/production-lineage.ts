import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import { EnvironmentFileStateSchema } from '../build/environment-file-state.ts';
import { ServingCompositionSchema } from '../plan/serving-composition.ts';

export const ProductionIdentitySchema = z
  .object({
    runtimeSha: GitShaSchema,
    lineageAnchorSha: GitShaSchema,
    servingComposition: ServingCompositionSchema.optional(),
    /**
     * The state of the deployment's environment file when the composition was read, said by its
     * digest. A plan compares it with what the reused outputs were built with.
     */
    environmentFile: EnvironmentFileStateSchema.optional(),
  })
  .superRefine((value, context) => {
    if (
      value.servingComposition &&
      value.servingComposition.releaseSha !== value.runtimeSha
    )
      context.addIssue({
        code: 'custom',
        path: ['servingComposition', 'releaseSha'],
        message: 'serving composition does not match the current release',
      });
  });
export type ProductionIdentity = z.infer<typeof ProductionIdentitySchema>;

export const ProductionLineageReceiptSchema = z.object({
  schemaVersion: z.literal(1),
  runtimeSha: GitShaSchema,
  previousAnchorSha: GitShaSchema,
  lineageAnchorSha: GitShaSchema,
  treeOid: GitShaSchema,
  targetSha: GitShaSchema,
  branch: z.string().min(1),
  createdAt: UtcInstantSchema,
});

export function productionLineagePaths(runtimeRoot: string): {
  root: string;
  pointer: string;
  receipts: string;
} {
  const root = path.join(runtimeRoot, 'state', 'runtime', 'lineage');
  return {
    root,
    pointer: path.join(root, 'current'),
    receipts: path.join(root, 'receipts'),
  };
}

function parseProductionLineagePointer(bytes: string): ProductionIdentity {
  const [runtimeSha, lineageAnchorSha, extra] = bytes.trim().split('\n');
  if (!runtimeSha || !lineageAnchorSha || extra !== undefined) {
    throw new Error('Production lineage pointer is invalid');
  }
  return ProductionIdentitySchema.parse({ runtimeSha, lineageAnchorSha });
}

/**
 * Validate the directory basename that `<runtimeRoot>/current` resolves to.
 *
 * A pre-DevKit deployment often leaves `current -> releases/<7-char-sha>` or another non-SHA
 * directory name on disk. Parsing that raw through `GitShaSchema` surfaces a low-level regex
 * failure on `runtimeSha`/`lineageAnchorSha` instead of naming the legacy `current` symlink.
 */
export function parseCurrentReleaseSha(candidate: string, currentLink: string): string {
  const parsed = GitShaSchema.safeParse(candidate);
  if (!parsed.success) {
    throw new Error(
      `legacy-current-release-link: ${currentLink} points to legacy non-DevKit release directory "${candidate}" (expected a 40-character lowercase Git SHA under releases/). Archive or remove the legacy current symlink and non-DevKit releases before running the first DevKit deploy.`,
    );
  }
  return parsed.data;
}

export async function readTrustedLineageAnchor(
  runtimeRoot: string,
  runtimeSha: string,
): Promise<string> {
  const parsedRuntime = parseCurrentReleaseSha(
    runtimeSha,
    path.join(runtimeRoot, 'current'),
  );
  try {
    const pointer = parseProductionLineagePointer(
      await readFile(productionLineagePaths(runtimeRoot).pointer, 'utf8'),
    );
    return pointer.runtimeSha === parsedRuntime
      ? pointer.lineageAnchorSha
      : parsedRuntime;
  } catch (error) {
    if (isMissing(error)) {
      return parsedRuntime;
    }
    throw error;
  }
}
