import { createHash } from 'node:crypto';
import { z } from 'zod';
import { canonicalJson, GitShaSchema } from '../../../src/index.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { ReleaseInvocationIdSchema } from '../engine/schema-core.ts';
import {
  MAX_RELEASE_LOG_SLICE_BYTES,
  MAX_RELEASE_LOG_SLICE_LINES,
} from '../node/read/read-inputs.ts';
import { StageLogEntrySchema } from './log-artifact-contract.ts';

export const ReleaseLiveLogReferenceSchema = z.string().regex(/^rlf1_[A-Za-z0-9_-]{43}$/);
const NodeReleaseLiveLogCursorSchema = z.string().regex(/^nfc1_[A-Za-z0-9_-]{43}$/);

export function releaseLiveLogReference(input: {
  identity: z.input<typeof ReleaseObservationIdentitySchema>;
  invocationId: string;
  attemptId: string;
  sha: string;
}): string {
  return `rlf1_${createHash('sha256')
    .update(
      canonicalJson({
        identity: ReleaseObservationIdentitySchema.parse(input.identity),
        invocationId: ReleaseInvocationIdSchema.parse(input.invocationId),
        attemptId: z.uuid().parse(input.attemptId),
        sha: GitShaSchema.parse(input.sha),
      }),
    )
    .digest('base64url')}`;
}

export const NodeReleaseLiveLogReadInputSchema = z.strictObject({
  reference: ReleaseLiveLogReferenceSchema,
  after: NodeReleaseLiveLogCursorSchema.nullable().default(null),
  maxBytes: z.number().int().min(256).max(MAX_RELEASE_LOG_SLICE_BYTES).default(32_768),
  maxLines: z.number().int().min(1).max(MAX_RELEASE_LOG_SLICE_LINES).default(100),
});
export type NodeReleaseLiveLogReadInput = z.input<
  typeof NodeReleaseLiveLogReadInputSchema
>;

const LiveLogIdentitySchema = z.strictObject({
  reference: ReleaseLiveLogReferenceSchema,
  identity: ReleaseObservationIdentitySchema,
  nodeId: z.string().regex(/^[a-z0-9-]+$/),
  initiator: z.literal('unknown'),
  invocationId: ReleaseInvocationIdSchema,
  attemptId: z.uuid(),
  sha: GitShaSchema,
});

const LiveLogEntriesSchema = LiveLogIdentitySchema.extend({
  schema: z.literal('node-release-log-follow/v1'),
  status: z.enum(['live', 'ended', 'truncated']),
  entries: z.array(StageLogEntrySchema),
  returnedBytes: z.number().int().nonnegative(),
  nextCursor: NodeReleaseLiveLogCursorSchema.nullable(),
  releaseState: z.enum(['running', 'rehearsed', 'verified', 'failed', 'abandoned']),
}).strict();

export const NodeReleaseLiveLogReadResultSchema = z.discriminatedUnion('status', [
  LiveLogEntriesSchema,
  LiveLogIdentitySchema.extend({
    schema: z.literal('node-release-log-follow/v1'),
    status: z.literal('waiting'),
    nextCursor: NodeReleaseLiveLogCursorSchema.nullable(),
  }).strict(),
  z.strictObject({
    schema: z.literal('node-release-log-follow/v1'),
    status: z.enum(['expired', 'gap', 'denied', 'unavailable']),
    reference: ReleaseLiveLogReferenceSchema,
    reason: z.enum([
      'unknown-reference',
      'cursor-expired',
      'cursor-mismatch',
      'identity-mismatch',
      'capture-unavailable',
      'source-unavailable',
    ]),
  }),
]);
export type NodeReleaseLiveLogReadResult = z.infer<
  typeof NodeReleaseLiveLogReadResultSchema
>;
