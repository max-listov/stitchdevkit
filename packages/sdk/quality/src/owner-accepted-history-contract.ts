import { z } from 'zod';
import { OffsetInstantSchema, Sha256HexSchema } from '../../src/wire-primitives.ts';
import { RepositoryRelativePathSchema } from './repository-content-contract.ts';

/** An owner accepts missing historical authorship, never supplies an invented author. */
export const OwnerAcceptedHistorySchema = z.strictObject({
  task: RepositoryRelativePathSchema.refine(
    (value) => !value.includes('/') && !/[*?]/.test(value) && value.endsWith('.md'),
    'must name one exact task basename',
  ),
  sha256: Sha256HexSchema,
  rule: z.literal('missing-required-participant-role'),
  token: z.literal('authored'),
  acceptedBy: z.string().trim().min(1).max(200),
  acceptedAt: OffsetInstantSchema,
  reason: z.string().trim().min(1).max(4000),
  evidence: z.strictObject({
    file: RepositoryRelativePathSchema,
    sha256: Sha256HexSchema,
  }),
});
export type OwnerAcceptedHistory = z.infer<typeof OwnerAcceptedHistorySchema>;
