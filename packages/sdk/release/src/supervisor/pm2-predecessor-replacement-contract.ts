import { ProcessInstanceSchema } from 'stitchkit/primitives';
import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import {
  Pm2PredecessorResourcesSchema,
  Pm2ResourceClosureSchema,
} from '../adapters/pm2-resource-contract.ts';
import { ReleaseCommandSchema } from '../contract/command-schema.ts';
import { ReleaseActivationAttemptSchema } from '../managed-application/application-activation-attempt.ts';

const Pm2PredecessorReplacementRequestShape = {
  candidateSha: GitShaSchema,
  processName: z.string().min(1),
  sha: GitShaSchema,
  generationDigest: Sha256HexSchema,
  pid: z.number().int().positive(),
  instance: ProcessInstanceSchema,
  instanceDigest: Sha256HexSchema,
  acceptsDisruptiveInterruption: z.literal(true),
  reason: z.string().trim().min(1).max(2048),
};

/** A single live predecessor may be replaced despite its known exit 1. This is not a stop policy. */
export const Pm2PredecessorReplacementRequestSchema = z.strictObject(
  Pm2PredecessorReplacementRequestShape,
);
const RecordedPm2PredecessorReplacementRequestSchema = z.object(
  Pm2PredecessorReplacementRequestShape,
);
export type Pm2PredecessorReplacementRequest = z.infer<
  typeof Pm2PredecessorReplacementRequestSchema
>;
export const Pm2PredecessorReplacementRequestsSchema = z
  .array(Pm2PredecessorReplacementRequestSchema)
  .min(1)
  .max(256)
  .refine(
    (requests) =>
      new Set(requests.map((request) => request.processName)).size === requests.length,
    'predecessor replacement processes must be unique',
  );

export const Pm2PredecessorReplacementProbeSchema = z.strictObject({
  id: z.string().min(1).max(128),
  command: ReleaseCommandSchema,
  timeoutMs: z.number().int().min(100).max(60000),
});
export type Pm2PredecessorReplacementProbe = z.infer<
  typeof Pm2PredecessorReplacementProbeSchema
>;

/** The before-stop capture remains durable even when stop or its after-stop probe fails. */
export const Pm2PredecessorReplacementEvidenceSchema = z.object({
  request: RecordedPm2PredecessorReplacementRequestSchema,
  attempt: ReleaseActivationAttemptSchema,
  resources: Pm2PredecessorResourcesSchema,
  released: Pm2ResourceClosureSchema.optional(),
  probeId: z.string().min(1).max(128),
  checkedBeforeAt: UtcInstantSchema,
  checkedAfterAt: UtcInstantSchema.optional(),
});
export type Pm2PredecessorReplacementEvidence = z.infer<
  typeof Pm2PredecessorReplacementEvidenceSchema
>;

export type Pm2PredecessorReplacementRequests = z.infer<
  typeof Pm2PredecessorReplacementRequestsSchema
>;
