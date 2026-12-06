import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { StopTimeoutMsSchema } from '../contract/stop-timeout.ts';
import { ObservedProcessInstanceSchema } from './process-instance-contract.ts';

/** Read-only admission evidence; it never says that a stop command was issued. */
export const ProcessPredecessorStopTimeoutSchema = z.strictObject({
  name: z.string().min(1),
  pid: z.number().int().positive().nullable(),
  pmId: z.number().int().nonnegative().nullable(),
  releaseSha: GitShaSchema.nullable(),
  generationDigest: Sha256HexSchema.nullable(),
  instanceDigest: Sha256HexSchema.nullable(),
  instance: ObservedProcessInstanceSchema.nullable(),
  declaredTimeoutMs: StopTimeoutMsSchema.nullable(),
  effectiveTimeoutMs: z.number().int().positive().nullable(),
  requiredTimeoutMs: StopTimeoutMsSchema,
  source: z.enum(['pm2-row', 'unknown']),
  verdict: z.enum(['accepted', 'refused']),
  refusal: z.string().min(1).nullable(),
  checkedAt: UtcInstantSchema,
  commandIssued: z.literal(false),
});
export type ProcessPredecessorStopTimeout = z.infer<
  typeof ProcessPredecessorStopTimeoutSchema
>;
