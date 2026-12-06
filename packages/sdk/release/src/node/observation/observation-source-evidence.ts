import { z } from 'zod';
import { canonicalDigestPure } from '../../../../src/canonical-digest-pure.ts';
import { canonicalJson } from '../../../../src/canonical-serialization.ts';
import { Sha256HexSchema } from '../../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../../contract/observation.ts';

/** JSON is retained before any version-specific projection adds or removes fields. */
export const ObservationSourceRecordSchema = z.record(z.string(), z.json());
export type ObservationSourceRecord = z.infer<typeof ObservationSourceRecordSchema>;

export function observationSourceDigest(record: ObservationSourceRecord): string {
  return canonicalDigestPure(record);
}

export const ObservationSourceEvidenceSchema = z
  .strictObject({
    schema: z.literal('observation-source-evidence/v1'),
    algorithm: z.literal('canonical-json-sha256'),
    identity: ReleaseObservationIdentitySchema,
    ownerCursor: z.string().regex(/^v1-[0-9]{20}$/),
    digest: Sha256HexSchema,
    record: ObservationSourceRecordSchema,
  })
  .superRefine((value, context) => {
    const identity = ReleaseObservationIdentitySchema.safeParse(value.record.observation);
    if (
      !identity.success ||
      canonicalJson(identity.data) !== canonicalJson(value.identity) ||
      value.record.schemaVersion !== 1 ||
      value.record.cursor !== value.ownerCursor
    )
      context.addIssue({
        code: 'custom',
        path: ['record'],
        message: 'Source evidence identity/cursor differs from its owner record',
      });
    if (observationSourceDigest(value.record) !== value.digest)
      context.addIssue({
        code: 'custom',
        path: ['digest'],
        message: 'Source evidence digest differs from the complete owner record',
      });
  });
export type ObservationSourceEvidence = z.infer<typeof ObservationSourceEvidenceSchema>;

export function observationSourceEvidence(
  record: ObservationSourceRecord,
): ObservationSourceEvidence {
  return ObservationSourceEvidenceSchema.parse({
    schema: 'observation-source-evidence/v1',
    algorithm: 'canonical-json-sha256',
    identity: record.observation,
    ownerCursor: record.cursor,
    digest: observationSourceDigest(record),
    record,
  });
}

export const NodeReleaseSourceEvidenceSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('available'),
    source: ObservationSourceEvidenceSchema,
    /** Digest of the first accepted projection, never recomputed by a newer SDK. */
    acceptedProjectionDigest: Sha256HexSchema,
    provenance: z.enum(['captured', 'reconstructed']),
  }),
  z.strictObject({
    status: z.literal('unproven'),
    reason: z.enum(['source-evidence-unavailable', 'projection-mismatch']),
    source: ObservationSourceEvidenceSchema.optional(),
    acceptedProjectionDigest: Sha256HexSchema.optional(),
  }),
]);
export type NodeReleaseSourceEvidence = z.infer<typeof NodeReleaseSourceEvidenceSchema>;

export const ObservationSourceCollisionSchema = z.strictObject({
  eventId: z.string().min(1).max(200),
  acceptedDigest: Sha256HexSchema,
  receivedDigest: Sha256HexSchema,
  acceptedOwnerCursor: z.string().regex(/^v1-[0-9]{20}$/),
  receivedOwnerCursor: z.string().regex(/^v1-[0-9]{20}$/),
});
export type ObservationSourceCollision = z.infer<typeof ObservationSourceCollisionSchema>;
