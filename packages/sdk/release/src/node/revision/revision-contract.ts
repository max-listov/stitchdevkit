import { z } from 'zod';
import { GitShaSchema, Sha256HexSchema } from '../../../../src/wire-primitives.ts';

export const RevisionSourceSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('committed'), sha: GitShaSchema }),
  z.strictObject({
    kind: z.literal('workspace-snapshot'),
    sha: GitShaSchema,
    baseSha: GitShaSchema,
    parentSha: GitShaSchema,
  }),
]);

export const RevisionPublicationPolicySchema = z.enum(['standard', 'expedited']);

export const RevisionPublicationReceiptContextSchema = z.strictObject({
  schema: z.literal('revision-publication-context/v1'),
  requestId: z.uuid(),
  requestDigest: Sha256HexSchema,
  source: RevisionSourceSchema,
  policy: RevisionPublicationPolicySchema,
  profileKind: z.enum(['development', 'production', 'preview']),
  profileRevision: z.number().int().nonnegative(),
  releasePlanDigest: Sha256HexSchema,
  executionPlanDigest: Sha256HexSchema,
  plannedGates: z.array(z.string().regex(/^[a-z0-9-]+$/)),
  omittedGates: z.array(z.string().regex(/^[a-z0-9-]+$/)),
});
export type RevisionPublicationReceiptContext = z.infer<
  typeof RevisionPublicationReceiptContextSchema
>;
