import { GitShaSchema, UtcInstantSchema } from 'stitchdevkit';
import { z } from 'zod';
import { ReleaseVersionSchema } from '../../packages/sdk/src/release-version.ts';
import { ReleaseOwnerProfileSchema } from './contract.ts';

const SealRequestSchema = z.object({
  candidateSha: GitShaSchema,
  version: ReleaseVersionSchema,
  packageVersion: z.string(),
  sealedAt: UtcInstantSchema,
});
export type SealRequest = z.infer<typeof SealRequestSchema>;

export type SealDecision =
  | { status: 'already-sealed'; version: string; candidateSha: string }
  | {
      /** `resealed`: the same version for another commit, after an attempt that did not publish. */
      status: 'sealed' | 'resealed';
      previousVersion: string;
      previousCandidateSha: string;
      /** The next profile, in the shape the installed one has — only the three sealed fields change. */
      text: string;
    };

/**
 * Seal the owner profile for one candidate, or say it already is.
 *
 * The transaction reads its candidate from the root-owned profile and takes no
 * arguments, so choosing what to publish is a write to that file. It was done
 * by hand — a script kept outside this repository rewrote `candidateSha`,
 * `version` and `sealedAt` — and nothing checked that the version sealed was the
 * version the tree claims, or that the result was still a valid profile. Here
 * both are refused before anything is written: a version the checkout does not
 * carry, and a profile the transaction would not read.
 *
 * The same version for another commit is a corrected candidate, and is
 * `resealed`: whoever writes the file must first set the earlier attempt aside,
 * which the transaction's `abandon` refuses once that attempt published.
 */
export function sealOwnerProfile(installed: string, input: SealRequest): SealDecision {
  const request = SealRequestSchema.parse(input);
  if (request.version !== request.packageVersion) {
    throw new Error(
      `release-seal-version-mismatch: asked for ${request.version}, the checkout claims ${request.packageVersion}`,
    );
  }
  const raw = z.record(z.string(), z.unknown()).parse(JSON.parse(installed));
  const current = ReleaseOwnerProfileSchema.parse(raw);
  if (
    current.candidateSha === request.candidateSha &&
    current.version === request.version
  ) {
    return {
      status: 'already-sealed',
      version: current.version,
      candidateSha: current.candidateSha,
    };
  }
  const next = {
    ...raw,
    candidateSha: request.candidateSha,
    version: request.version,
    sealedAt: request.sealedAt,
  };
  ReleaseOwnerProfileSchema.parse(next);
  return {
    status: current.version === request.version ? 'resealed' : 'sealed',
    previousVersion: current.version,
    previousCandidateSha: current.candidateSha,
    text: `${JSON.stringify(next, null, 2)}\n`,
  };
}
