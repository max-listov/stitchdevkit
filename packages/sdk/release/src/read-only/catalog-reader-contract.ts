import { z } from 'zod';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';

export const CatalogReaderCapabilitySchema = z.strictObject({
  candidateSha256: Sha256HexSchema.nullable(),
  pid: z.number().int().positive(),
});
