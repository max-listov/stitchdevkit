import { z } from 'zod';
import { Sha256HexSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';

/**
 * Proof that gates ran, bound to the bytes they ran on.
 *
 * A candidate prepared from an artifact deliberately runs no gate: the bytes
 * were built and checked on the node that packed them, and re-running here
 * would check a *different* build — the exact defect the artifact exists to
 * remove. That decision is right, and the record of it was not.
 *
 * What was written down was `mode: 'executed'` with an empty gate list and the
 * words "gates ran on these exact bytes". The manifest beside it proves the
 * bytes are the ones that were packed; it proves nothing whatever about
 * anything having been run over them. Reading integrity as quality is the whole
 * mistake, and it is invisible afterwards — the evidence looks like every other
 * successful release.
 *
 * So the two claims are carried by two objects. The manifest says *these are
 * the bytes*. This says *these gates passed on the artifact with that identity*.
 * Neither borrows the other's authority, and an artifact without this is
 * refused rather than adopted on the strength of its checksums.
 */
export const ArtifactGateReceiptSchema = z.strictObject({
  schema: z.literal('artifact-gate-receipt/v1'),
  /**
   * The artifact identity these gates ran against.
   *
   * The identity commits to the revision, the declared inputs and the platform, and
   * it does not commit to the bytes: two builds of one revision that differ in a file
   * (a build that is not reproducible, a file swapped after the gates) share it. A
   * receipt that named only the identity followed the gates to bytes they never ran on.
   */
  artifactDigest: Sha256HexSchema,
  /**
   * The digest of the files the gates ran on, the manifest's `contentDigest`.
   *
   * Neither alone is enough. The identity alone is the hole above; the content alone
   * would follow the bytes into a release that never asked for them. Absent only in a
   * receipt written before it existed, which is read as it was written and is not
   * accepted for a new adoption: nothing in it says which bytes the gates covered.
   */
  contentDigest: Sha256HexSchema.optional(),
  /** The gate ids that executed, canonically ordered so two receipts compare. */
  gates: z
    .array(z.string().min(1))
    .min(1)
    .superRefine((values, context) => {
      const canonical = [...new Set(values)].sort();
      if (
        canonical.length !== values.length ||
        canonical.some((value, index) => value !== values[index])
      ) {
        context.addIssue({
          code: 'custom',
          message: 'gate ids must be unique and canonically sorted',
        });
      }
    }),
  /**
   * Where they ran, in the only terms this program has for a place.
   *
   * Platform, architecture and runtime version and nothing else: a machine
   * name would say who ran it, which is not a property of the release and not
   * something an artifact should carry between organisations.
   */
  ranOn: z.strictObject({
    platform: z.string().min(1),
    arch: z.string().min(1),
    runtimeVersion: z.string().min(1),
  }),
  completedAt: UtcInstantSchema,
});
export type ArtifactGateReceipt = z.infer<typeof ArtifactGateReceiptSchema>;

type ArtifactGateReceiptVerdict =
  | { status: 'accepted'; receipt: ArtifactGateReceipt }
  | {
      status: 'refused';
      reason:
        | 'artifact-gate-receipt-missing'
        | 'artifact-gate-receipt-foreign'
        | 'artifact-gate-receipt-content-unbound'
        | 'artifact-gate-receipt-content-mismatch';
      detail: string;
    };

/**
 * The receipt is for this artifact, or it is not evidence about this artifact.
 *
 * "This artifact" is two things: the identity it was packed under and the files it holds.
 * Both are compared; the second is what separates a build from another build of the same
 * revision.
 *
 * A receipt from a neighbouring build is the same failure as no receipt at all,
 * only harder to see: every field parses, the gates are real, and the bytes
 * they covered are somewhere else entirely.
 */
export function judgeArtifactGateReceipt(input: {
  receipt: ArtifactGateReceipt | null;
  artifactDigest: string;
  /** The digest of the files being accepted, from the manifest that was just verified. */
  contentDigest: string;
}): ArtifactGateReceiptVerdict {
  if (!input.receipt) {
    return {
      status: 'refused',
      reason: 'artifact-gate-receipt-missing',
      detail:
        'An artifact is adopted instead of built, so nothing runs its gates here; without a receipt bound to its identity nothing ever ran them anywhere this node can see.',
    };
  }
  if (input.receipt.artifactDigest !== input.artifactDigest) {
    return {
      status: 'refused',
      reason: 'artifact-gate-receipt-foreign',
      detail: `the receipt covers artifact ${input.receipt.artifactDigest}, these bytes are ${input.artifactDigest}`,
    };
  }
  if (input.receipt.contentDigest === undefined) {
    return {
      status: 'refused',
      reason: 'artifact-gate-receipt-content-unbound',
      detail:
        'the receipt was written before receipts named the files the gates ran on, so it cannot say that these are those files; pack the artifact again',
    };
  }
  if (input.receipt.contentDigest !== input.contentDigest) {
    return {
      status: 'refused',
      reason: 'artifact-gate-receipt-content-mismatch',
      detail: `the gates ran on files that hash to ${input.receipt.contentDigest}, these files hash to ${input.contentDigest}`,
    };
  }
  return { status: 'accepted', receipt: input.receipt };
}

/** What an operator reads on the evidence line of a release that adopted bytes. */
export function describeArtifactGateReceipt(receipt: ArtifactGateReceipt): string {
  return `${receipt.gates.length} gate(s) passed on ${receipt.ranOn.platform}/${receipt.ranOn.arch} (${receipt.ranOn.runtimeVersion}) at ${receipt.completedAt}; these bytes are the bytes they covered`;
}
