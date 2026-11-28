import { z } from 'zod';
import { ReleaseVersionSchema } from './release-version.ts';
import { GitShaSchema, Sha256HexSchema, UtcInstantSchema } from './wire-primitives.ts';

const Base64Schema = z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/);

/**
 * What a signature covers: every field the producer wrote except the envelope that carries the
 * digest and the signature themselves.
 *
 * The signed records — release manifest, channel statement, revocation — are read by nodes that
 * were installed before the producer that wrote them. A reader that knew only its own fields and
 * digested only those refused every record with a field added later (`corrupt-manifest`), so a
 * new record shape needed a bridge onto every node. The digest is taken over the whole record as
 * written, so a field a reader does not know is covered by the signature exactly like one it
 * does, and the schemas below read their own fields and leave the rest alone. A record with no
 * unknown field digests exactly as before.
 */
export function signedContentOf(
  raw: unknown,
  envelope: readonly string[],
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(z.record(z.string(), z.unknown()).parse(raw)).filter(
      ([key]) => !envelope.includes(key),
    ),
  );
}

const ReleaseOriginProducerSchema = z.object({
  id: z.string().min(1),
  algorithm: z.literal('ed25519'),
  keyId: Sha256HexSchema,
});

const ReleaseOriginObjectSchema = z.object({
  name: z.string().regex(/^[a-zA-Z0-9._-]+$/),
  sha256: Sha256HexSchema,
  bytes: z.number().int().positive(),
});
export type ReleaseOriginObject = z.infer<typeof ReleaseOriginObjectSchema>;

export const ReleaseOriginManifestContentSchema = z
  .object({
    schemaVersion: z.literal(1),
    version: ReleaseVersionSchema,
    sourceSha: GitShaSchema,
    suiteDigest: Sha256HexSchema,
    publishedAt: UtcInstantSchema,
    expiresAt: UtcInstantSchema,
    retentionUntil: UtcInstantSchema,
    producer: ReleaseOriginProducerSchema,
    suiteManifest: ReleaseOriginObjectSchema,
    suiteAssets: z.array(ReleaseOriginObjectSchema).superRefine((assets, context) => {
      if (assets.length !== 2 && assets.length !== 6)
        context.addIssue({
          code: 'custom',
          message:
            'Origin carries one current artifact pair or three historical artifact pairs',
        });
    }),
    sourceArchive: ReleaseOriginObjectSchema.extend({
      format: z.literal('git-archive-tar.gz'),
    }),
  })
  .superRefine((value, context) => {
    if (Date.parse(value.expiresAt) <= Date.parse(value.publishedAt)) {
      context.addIssue({
        code: 'custom',
        path: ['expiresAt'],
        message: 'expiresAt must be after publishedAt',
      });
    }
    if (Date.parse(value.retentionUntil) < Date.parse(value.expiresAt)) {
      context.addIssue({
        code: 'custom',
        path: ['retentionUntil'],
        message: 'retentionUntil must not precede expiresAt',
      });
    }
    const names = [
      value.suiteManifest.name,
      ...value.suiteAssets.map((entry) => entry.name),
      value.sourceArchive.name,
    ];
    if (new Set(names).size !== names.length) {
      context.addIssue({ code: 'custom', message: 'Origin object names must be unique' });
    }
  });
export type ReleaseOriginManifestContent = z.infer<
  typeof ReleaseOriginManifestContentSchema
>;

export const ReleaseOriginManifestSchema = z.object({
  ...ReleaseOriginManifestContentSchema.shape,
  releaseDigest: Sha256HexSchema,
  signature: Base64Schema,
});
export type ReleaseOriginManifest = z.infer<typeof ReleaseOriginManifestSchema>;

export const ReleaseOriginRevocationContentSchema = z.object({
  schemaVersion: z.literal(1),
  version: ReleaseVersionSchema,
  releaseDigest: Sha256HexSchema,
  revokedAt: UtcInstantSchema,
  reason: z.string().min(1),
  producer: ReleaseOriginProducerSchema,
});
export const ReleaseOriginRevocationSchema = z.object({
  ...ReleaseOriginRevocationContentSchema.shape,
  signature: Base64Schema,
});
export type ReleaseOriginRevocation = z.infer<typeof ReleaseOriginRevocationSchema>;

export const ReleaseOriginChannelStatementContentSchema = z.object({
  schemaVersion: z.literal(1),
  channel: z.string().regex(/^[a-z0-9-]+$/),
  revision: z.number().int().positive(),
  version: ReleaseVersionSchema,
  releaseDigest: Sha256HexSchema,
  receiptDigest: Sha256HexSchema,
  previousStatementDigest: Sha256HexSchema.nullable(),
  action: z.enum(['promote', 'rollback']),
  reason: z.string().min(1).max(512).nullable(),
  changedAt: UtcInstantSchema,
  producer: ReleaseOriginProducerSchema,
});

export const ReleaseOriginChannelStatementSchema = z.object({
  ...ReleaseOriginChannelStatementContentSchema.shape,
  statementDigest: Sha256HexSchema,
  signature: Base64Schema,
});
export type ReleaseOriginChannelStatement = z.infer<
  typeof ReleaseOriginChannelStatementSchema
>;

export const ReleaseOriginEvidenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('github-release'),
    repository: z.string().min(1),
    fallbackFromInternal: z.boolean().default(false),
  }),
  z.strictObject({
    kind: z.literal('internal'),
    version: ReleaseVersionSchema,
    sourceSha: GitShaSchema,
    suiteDigest: Sha256HexSchema,
    releaseDigest: Sha256HexSchema,
    sourceArchiveSha256: Sha256HexSchema,
    producerKeyId: Sha256HexSchema,
  }),
]);
export type ReleaseOriginEvidence = z.infer<typeof ReleaseOriginEvidenceSchema>;

export const ReleaseOriginReadOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    manifest: ReleaseOriginManifestSchema,
    objectPaths: z.record(z.string(), z.string()),
    channel: ReleaseOriginChannelStatementSchema.nullable().default(null),
    /**
     * Which revision the channel history was proved from on this call.
     *
     * `1` means this call walked and verified the whole chain; a larger number
     * means the chain was already proved to that revision minus one earlier in
     * this process and this call extended the proof from there; `null` means no
     * chain was walked at all, which is what a version-pinned read does.
     *
     * It is on the answer rather than left implicit because the two are not the
     * same guarantee, and a caller that needs the full walk must be able to see
     * that it got one instead of assuming it from the word `ok`.
     */
    historyVerifiedFrom: z.number().int().positive().nullable().default(null),
  }),
  z.strictObject({
    status: z.literal('not-found'),
    version: ReleaseVersionSchema.nullable(),
  }),
  z.strictObject({
    status: z.literal('expired'),
    version: ReleaseVersionSchema,
    expiredAt: UtcInstantSchema,
  }),
  z.strictObject({
    status: z.literal('revoked'),
    version: ReleaseVersionSchema,
    reason: z.string().min(1),
    revokedAt: UtcInstantSchema,
  }),
  z.strictObject({
    status: z.literal('invalid-signature'),
    version: ReleaseVersionSchema.nullable(),
  }),
  z.strictObject({
    status: z.literal('corrupt-manifest'),
    version: ReleaseVersionSchema.nullable(),
  }),
  /**
   * A file of the origin that the operating system would not read (permissions, I/O, a link
   * where a file belongs). It is no verdict on the bytes: `corrupt-manifest` says they were
   * read and are not what they must be; this says they were never seen, and `reason` is
   * what the operating system reported.
   */
  z.strictObject({
    status: z.literal('unreadable'),
    version: ReleaseVersionSchema.nullable(),
    object: z.string().min(1),
    reason: z.string().min(1),
  }),
  z.strictObject({
    status: z.literal('identity-mismatch'),
    expectedKeyId: Sha256HexSchema,
    observedKeyId: Sha256HexSchema,
  }),
  z.strictObject({
    status: z.literal('digest-mismatch'),
    expectedSuiteDigest: Sha256HexSchema,
    observedSuiteDigest: Sha256HexSchema,
  }),
  z.strictObject({
    status: z.literal('partial-publication'),
    version: ReleaseVersionSchema,
    object: z.string().min(1),
  }),
  z.strictObject({
    status: z.literal('corrupt-object'),
    version: ReleaseVersionSchema,
    object: z.string().min(1),
    expectedSha256: Sha256HexSchema,
    observedSha256: Sha256HexSchema,
  }),
  z.strictObject({
    status: z.literal('corrupt-object-size'),
    version: ReleaseVersionSchema,
    object: z.string().min(1),
    expectedBytes: z.number().int().positive(),
    observedBytes: z.number().int().nonnegative(),
  }),
]);
export type ReleaseOriginReadOutcome = z.infer<typeof ReleaseOriginReadOutcomeSchema>;
