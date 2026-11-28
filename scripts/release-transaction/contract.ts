import path from 'node:path';
import {
  GitShaSchema,
  RELEASE_TRANSACTION_STAGES,
  type ReleaseReceipt,
  ReleaseReceiptContentSchema,
  ReleaseReceiptSchema,
  ReleaseTransactionStageSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from 'stitchdevkit';
import { z } from 'zod';
import {
  type ReleaseTransactionState,
  ReleaseTransactionStateSchema,
} from '../../packages/sdk/release/src/node/release/abandoned-release-transaction-io.ts';
import { ReleaseVersionSchema } from '../../packages/sdk/src/release-version.ts';

export {
  RELEASE_TRANSACTION_STAGES,
  type ReleaseReceipt,
  ReleaseReceiptContentSchema,
  ReleaseReceiptSchema,
  ReleaseTransactionStageSchema,
  type ReleaseTransactionState,
  ReleaseTransactionStateSchema,
};

function canonicalAbsolutePath(roots: readonly string[]) {
  return z
    .string()
    .min(2)
    .refine(path.isAbsolute, 'path must be absolute')
    .refine((value) => path.normalize(value) === value, 'path must be canonical')
    .refine(
      (value) => roots.some((root) => value.startsWith(`${root}/`)),
      `path must be below ${roots.join(' or ')}`,
    );
}

const ReleaseOwnerProfileFields = {
  repositoryRoot: canonicalAbsolutePath(['/home', '/opt', '/srv']),
  originRoot: canonicalAbsolutePath(['/srv', '/var/lib']),
  stateRoot: canonicalAbsolutePath(['/var/lib']),
  publicKeyPath: canonicalAbsolutePath(['/etc']),
  privateKeyPath: canonicalAbsolutePath(['/etc']),
  gateUser: z
    .string()
    .regex(/^[A-Za-z_][A-Za-z0-9_-]*$/)
    .refine((value) => value !== 'root', 'gate user must be non-root'),
  channel: z.literal('stable'),
  producerId: z.string().min(1).max(128),
  taggerName: z.string().min(1).max(128),
  taggerEmail: z.email(),
  candidateSha: GitShaSchema,
  version: ReleaseVersionSchema,
  sealedAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema,
  retentionUntil: UtcInstantSchema,
  mirror: z.strictObject({ enabled: z.boolean(), remote: z.literal('origin') }),
};

/**
 * ReleaseVersionSchema 2 of the installed owner profile is the only form read. The file is
 * root-owned and sealed by the transaction, so a copy in another version is
 * refused by name with the one edit that makes it readable; a reader that
 * accepted it silently would let two installations disagree about what the
 * sealed policy contains.
 */
export const ReleaseOwnerProfileSchema = z
  .strictObject({
    schemaVersion: z.literal(2, {
      error:
        'release-owner-profile-migration-required: the installed profile is not schemaVersion 2; set "schemaVersion" to 2 in the root-owned profile file (the other fields are unchanged) and run the release again',
    }),
    ...ReleaseOwnerProfileFields,
  })
  .superRefine((value, context) => {
    const roots = [value.repositoryRoot, value.originRoot, value.stateRoot];
    if (new Set(roots).size !== roots.length) {
      context.addIssue({
        code: 'custom',
        message: 'repository, origin and state roots must differ',
      });
    }
    if (value.publicKeyPath === value.privateKeyPath) {
      context.addIssue({
        code: 'custom',
        message: 'public and private key paths must differ',
      });
    }
    if (
      value.originRoot.startsWith(`${value.repositoryRoot}/`) ||
      value.stateRoot.startsWith(`${value.repositoryRoot}/`)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'mutable authority roots must not live below the checkout',
      });
    }
  });
export type ReleaseOwnerProfile = z.infer<typeof ReleaseOwnerProfileSchema>;

export const ReleaseTransitionRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  invocationId: z.uuid(),
  revision: z.number().int().positive(),
  previousDigest: Sha256HexSchema.nullable(),
  state: ReleaseTransactionStageSchema,
  recordedAt: UtcInstantSchema,
  evidenceDigest: Sha256HexSchema,
  recordDigest: Sha256HexSchema,
});

export const ReleaseTransactionOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('release-verified'),
    receipt: ReleaseReceiptSchema,
  }),
  z.strictObject({
    status: z.literal('identity-incomplete'),
    expectedKeyId: Sha256HexSchema,
    privateKeyPath: z.string(),
  }),
  z.strictObject({
    status: z.literal('fenced'),
    version: ReleaseVersionSchema,
    channel: z.string(),
  }),
  /** The gates passed in the clean workspace and the transaction stopped there on request. */
  z.strictObject({
    status: z.literal('gates-passed'),
    version: ReleaseVersionSchema,
    candidateSha: GitShaSchema,
  }),
  z.strictObject({
    status: z.literal('failed'),
    boundary: ReleaseTransactionStageSchema,
    message: z.string().min(1),
    /**
     * Where the evidence of this failure is still sitting.
     *
     * A failed attempt keeps its scratch — the reclaim only touches finished
     * ones — but nothing said so, so the directory was there and nobody looked
     * in it. A gate that failed inside the transaction and passes when rerun by
     * hand is exactly the case that needs the original workspace, and it
     * survives only until the next release sweeps it.
     */
    evidenceRoot: z.string().min(1).optional(),
  }),
]);
export type ReleaseTransactionOutcome = z.infer<typeof ReleaseTransactionOutcomeSchema>;
