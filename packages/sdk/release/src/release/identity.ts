import { z } from 'zod';
import { canonicalDigestPure } from '../../../src/canonical-digest-pure.ts';
import { GitShaSchema, Sha256HexSchema } from '../../../src/wire-primitives.ts';

export const ReleaseIdentitySchema = z.strictObject({
  schema: z.literal('release-identity/v1'),
  sha: GitShaSchema,
  /** Digest over the declared build inputs, with binding excluded. */
  inputDigest: Sha256HexSchema,
  digest: Sha256HexSchema,
});
export type ReleaseIdentity = z.infer<typeof ReleaseIdentitySchema>;

/**
 * Computed from the commit and the inputs a project declared, never from
 * whatever the build happened to read. An undeclared input cannot enter the
 * identity, which is the whole reason declaring them is worth anything.
 */
/**
 * The digest half of a release identity, on its own.
 *
 * Exported so a manifest that travels with the fingerprint map can be checked
 * against its own identity: a list of inputs nobody can verify against the
 * digest beside it is decoration, and decoration is what a refusal cannot be
 * built on.
 */
export function buildInputDigest(fingerprints: Readonly<Record<string, string>>): string {
  return canonicalDigestPure(fingerprints);
}

export function computeReleaseIdentity(input: {
  sha: string;
  buildInputFingerprints: Readonly<Record<string, string>>;
}): ReleaseIdentity {
  const inputDigest = buildInputDigest(input.buildInputFingerprints);
  return ReleaseIdentitySchema.parse({
    schema: 'release-identity/v1',
    sha: input.sha,
    inputDigest,
    digest: canonicalDigestPure({ sha: input.sha, inputDigest }),
  });
}
