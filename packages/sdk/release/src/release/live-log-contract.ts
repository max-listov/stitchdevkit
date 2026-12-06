import { z } from 'zod';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import { sha256Base64UrlPure } from '../../../src/sha256-pure.ts';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { ReleaseInvocationIdSchema } from '../engine/schema-core.ts';
import {
  NodeReleaseLiveLogCursorSchema,
  ReleaseLiveLogReferenceSchema,
} from '../node/read/read-cursors.ts';
import { StageLogEntrySchema } from './log-artifact-contract.ts';

export function releaseLiveLogReference(input: {
  identity: z.input<typeof ReleaseObservationIdentitySchema>;
  invocationId: string;
  attemptId: string;
  sha: string;
}): string {
  return `rlf1_${sha256Base64UrlPure(
    canonicalJson({
      identity: ReleaseObservationIdentitySchema.parse(input.identity),
      invocationId: ReleaseInvocationIdSchema.parse(input.invocationId),
      attemptId: z.uuid().parse(input.attemptId),
      sha: GitShaSchema.parse(input.sha),
    }),
  )}`;
}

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
