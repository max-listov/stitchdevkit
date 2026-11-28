import { z } from 'zod';
import {
  canonicalDigest,
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../../src/index.ts';
import { ArtifactOperationEvidenceSchema } from '../evidence-schema.ts';
import { ReusedOutputBindingMapSchema } from '../reused-output.ts';
import { BuildCacheEvidenceSchema } from '../schema-core.ts';

/**
 * What a prewarm that built the candidate leaves for the prepare that follows it: the facts of
 * the build that cannot be read back from the tree. The outputs themselves stay in the candidate
 * root. A prepare takes them only for the same build inputs, the same build environment and the
 * same serving release, because those decide what a build produces and which bytes a reused
 * output was bound to.
 */
export const PrebuiltCandidateSchema = z.object({
  previousSha: GitShaSchema.nullable(),
  /** What the build commands were given: the release environment and the engine that ran them. */
  buildEnvironmentDigest: Sha256HexSchema,
  buildInputFingerprints: z.record(z.string(), z.string()),
  buildCaches: BuildCacheEvidenceSchema,
  reusedOutputBindings: ReusedOutputBindingMapSchema,
  artifactOperations: z.array(ArtifactOperationEvidenceSchema),
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  durationMs: z.number().int().nonnegative(),
});
export type PrebuiltCandidate = z.infer<typeof PrebuiltCandidateSchema>;

/**
 * The digest of what a build is given beyond its declared inputs: the values of the release
 * environment and the runner. A value changed on the node between a prewarm and the release is
 * in bytes the prewarm built, so the release builds again.
 */
export function buildEnvironmentDigest(input: {
  releaseEnvironment: Record<string, string>;
  runnerSha256?: string;
}): string {
  return canonicalDigest({
    environment: Object.entries(input.releaseEnvironment).sort(([left], [right]) =>
      left.localeCompare(right),
    ),
    runner: input.runnerSha256 ?? null,
  });
}

/**
 * A prebuilt candidate that this prepare may not take. The preparation discards the candidate and
 * prepares it again from sources, so the optimisation never decides whether a release happens.
 */
export class PrebuiltCandidateUnusable extends Error {
  constructor(reason: string) {
    super(`prebuilt-candidate-unusable: ${reason}`);
    this.name = 'PrebuiltCandidateUnusable';
  }
}
