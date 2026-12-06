import { z } from 'zod';
import { Sha256HexSchema } from '../../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';
import {
  NodeReleaseLiveLogCursorSchema,
  NodeReleaseLogCursorSchema,
  NodeReleaseLogReferenceSchema,
  NodeReleaseObservationCursorSchema,
  NodeReleaseReceiptReferenceSchema,
  ReleaseLiveLogReferenceSchema,
} from './read-cursors.ts';

/**
 * What a reader may ask for, declared where a reader can reach it.
 *
 * These four bounds used to live beside the owner's own contracts, which reach
 * the release engine and through it `stitchdevkit`. A consumer that only
 * reads does not install that package — that is the whole point of the
 * read-only surfaces — so putting the receipt and log reads on the service
 * contract dragged the engine into the one import path that had been kept clear
 * of it, and the pure reader stopped resolving.
 *
 * Nothing here knows about a release. A reference, a cursor and two sizes are
 * the entire vocabulary, so both sides can name the same shape without either
 * one restating it.
 */
export const MAX_RELEASE_LOG_SLICE_BYTES = 65_536;
export const MAX_RELEASE_LOG_SLICE_LINES = 200;

const NodeReleaseArtifactOriginShape = {
  nodeCursor: NodeReleaseObservationCursorSchema,
  identity: ReleaseObservationIdentitySchema,
  ownerCursor: z.string().regex(/^v1-[0-9]{20}$/),
  eventId: z.string().min(1).max(200),
  sourceDigest: Sha256HexSchema,
  artifactSha256: Sha256HexSchema,
};

/** The accepted source binding used to resolve a remembered pre-rebuild address. */
export const NodeReleaseArtifactOriginSchema = z.object(NodeReleaseArtifactOriginShape);
const StrictNodeReleaseArtifactOriginSchema = z.strictObject(
  NodeReleaseArtifactOriginShape,
);
export type NodeReleaseArtifactOrigin = z.infer<typeof NodeReleaseArtifactOriginSchema>;

export const NodeReleaseArtifactRelocationSchema = z.object({
  schema: z.literal('node-release-artifact-relocation/v1'),
  fromReference: z.string().regex(/^nr[rl]1_[A-Za-z0-9_-]{43}$/),
  toReference: z.string().regex(/^nr[rl]1_[A-Za-z0-9_-]{43}$/),
  toNodeCursor: NodeReleaseObservationCursorSchema,
  origin: NodeReleaseArtifactOriginSchema,
});
export type NodeReleaseArtifactRelocation = z.infer<
  typeof NodeReleaseArtifactRelocationSchema
>;

export const NodeReleaseReceiptReadInputSchema = z.strictObject({
  reference: NodeReleaseReceiptReferenceSchema,
  relocation: StrictNodeReleaseArtifactOriginSchema.optional(),
  maxBytes: z.number().int().min(1_024).max(1_048_576).default(262_144),
});
export type NodeReleaseReceiptReadInput = z.input<
  typeof NodeReleaseReceiptReadInputSchema
>;

export const NodeReleaseLogReadInputSchema = z.strictObject({
  reference: NodeReleaseLogReferenceSchema,
  relocation: StrictNodeReleaseArtifactOriginSchema.optional(),
  after: NodeReleaseLogCursorSchema.nullable().default(null),
  maxBytes: z.number().int().min(256).max(MAX_RELEASE_LOG_SLICE_BYTES).default(32_768),
  maxLines: z.number().int().min(1).max(MAX_RELEASE_LOG_SLICE_LINES).default(100),
});
export type NodeReleaseLogReadInput = z.input<typeof NodeReleaseLogReadInputSchema>;

export const NodeReleaseLiveLogReadInputSchema = z.strictObject({
  reference: ReleaseLiveLogReferenceSchema,
  after: NodeReleaseLiveLogCursorSchema.nullable().default(null),
  maxBytes: z.number().int().min(256).max(MAX_RELEASE_LOG_SLICE_BYTES).default(32_768),
  maxLines: z.number().int().min(1).max(MAX_RELEASE_LOG_SLICE_LINES).default(100),
});
export type NodeReleaseLiveLogReadInput = z.input<
  typeof NodeReleaseLiveLogReadInputSchema
>;
