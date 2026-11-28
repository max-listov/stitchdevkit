import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { GitShaSchema, isMissing, UtcInstantSchema } from '../../../src/index.ts';
import { ServingCompositionSchema } from '../plan/serving-composition.ts';

export const ProductionIdentitySchema = z
  .object({
    runtimeSha: GitShaSchema,
    lineageAnchorSha: GitShaSchema,
    servingComposition: ServingCompositionSchema.optional(),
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

export async function readTrustedLineageAnchor(
  runtimeRoot: string,
  runtimeSha: string,
): Promise<string> {
  const parsedRuntime = GitShaSchema.parse(runtimeSha);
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
