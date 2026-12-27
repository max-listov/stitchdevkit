import { z } from 'zod';
import { canonicalDigest } from '../../../../src/canonical-json.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../../src/wire-primitives.ts';
import {
  type OutputEnvironmentFile,
  OutputEnvironmentFileSchema,
} from '../../build/environment-file-state.ts';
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
  /**
   * What the build commands were given: the release environment, the environment file linked
   * into the candidate and the engine that ran them.
   */
  buildEnvironmentDigest: Sha256HexSchema,
  /**
   * The environment file the prewarm's builds saw, so a refusal can name the file as its cause.
   * Absent in a marker an older engine wrote; its digest then differs and the candidate is built
   * again.
   */
  environmentFile: OutputEnvironmentFileSchema.optional(),
  buildInputFingerprints: z.record(z.string(), z.string()),
  buildCaches: BuildCacheEvidenceSchema,
  reusedOutputBindings: ReusedOutputBindingMapSchema,
  artifactOperations: z.array(ArtifactOperationEvidenceSchema),
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  durationMs: z.number().int().nonnegative(),
});
export type PrebuiltCandidate = z.infer<typeof PrebuiltCandidateSchema>;

/** What a build is given beyond its declared inputs. */
export interface BuildEnvironment {
  releaseEnvironment: Record<string, string>;
  environmentFile: OutputEnvironmentFile;
  runnerSha256?: string;
}

/**
 * The digest of what a build is given beyond its declared inputs: the values of the release
 * environment, the environment file linked into the candidate, and the runner. A value changed on
 * the node between a prewarm and the release is in bytes the prewarm built, so the release builds
 * again.
 */
export function buildEnvironmentDigest(input: BuildEnvironment): string {
  return canonicalDigest({
    environment: Object.entries(input.releaseEnvironment).sort(([left], [right]) =>
      left.localeCompare(right),
    ),
    environmentFile: input.environmentFile,
    runner: input.runnerSha256 ?? null,
  });
}

/**
 * Why a prewarm's build no longer matches what a build would be given now, or null when it does.
 * The environment file is named when it is what moved, by its path and never by a value.
 */
export function prebuiltEnvironmentDrift(input: {
  prebuilt: PrebuiltCandidate;
  current: BuildEnvironment;
  environmentFilePath: string;
}): string | null {
  if (input.prebuilt.buildEnvironmentDigest === buildEnvironmentDigest(input.current))
    return null;
  return input.prebuilt.environmentFile !== undefined &&
    input.prebuilt.environmentFile !== input.current.environmentFile
    ? `the build environment changed since the prewarm built the candidate: the environment file ${input.environmentFilePath} changed`
    : 'the build environment changed since the prewarm built the candidate';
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
