import { z } from 'zod';
import { ReleaseAvailabilityEvidenceSchema } from './release-availability.ts';
import { GitShaSchema, UtcInstantSchema } from './wire-primitives.ts';

/**
 * What one release did, as data an application can read and retell.
 *
 * Every consumer wanted the same message after a release — which components
 * changed, from which version to which, and whether the new one is proven —
 * and each rebuilt it from the raw release result: versions by `git show
 * <sha>:package.json`, components from its own table of processes, delivery by
 * hand over SSH. The release is the one party that knows all of it, so it says
 * it here once. A project can explicitly mark its commit subject as a public
 * summary; the transition carries that text unchanged, with its exact source.
 * Rendering, language and channel belong to the project.
 *
 * It lives in the lightweight contract leaf of `stitchdevkit`, rather than in the
 * release package: an application that reads a transition installs this and
 * nothing of the release engine — not `stitchkit`, whose second copy in a
 * backend on another version is a defect of its own, and not `socket.io`.
 */

/** The verdict of the run. */
export const ReleaseTransitionOutcomeSchema = z.enum([
  'verified',
  'failed',
  'rejected',
  'no-op',
]);

/**
 * What users are served after the run. The case that matters most is the one
 * no process start can reveal: a release that activated and then failed its
 * verification — the new version serves, and nothing has proven it.
 */
export const ReleaseTransitionImpactSchema = z.enum([
  'new-version-serving',
  'new-version-serving-unverified',
  'previous-version-serving',
  'nothing-changed',
  'unknown',
]);

export const ReleaseTransitionStageSchema = z.enum([
  'activated',
  'verified',
  'rolled-back',
  'failed',
]);

/** The project chooses what may become public; no source is selected implicitly. */
export const ReleasePublicSummarySourceSchema = z.enum(['commit-subject', 'none']);

/** Missing evidence and an intentionally omitted summary are different facts. */
export const ReleasePublicSummarySchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('available'),
    text: z
      .string()
      .min(1)
      .max(512)
      .refine(
        (text) => text === text.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text),
        'a public summary is one nonblank line without control characters',
      ),
    source: z.strictObject({ kind: z.literal('commit-subject'), sha: GitShaSchema }),
  }),
  z.strictObject({ status: z.literal('none') }),
  z.strictObject({
    status: z.literal('unavailable'),
    reason: z.enum([
      'not-declared',
      'source-unavailable',
      'invalid-source',
      'synthetic-source',
    ]),
  }),
]);
export type ReleasePublicSummary = z.infer<typeof ReleasePublicSummarySchema>;

export const ReleaseTransitionComponentSchema = z.strictObject({
  id: z.string().min(1),
  /** Whether this release put a new build of the component into service. */
  switched: z.boolean().nullable(),
  before: z.strictObject({
    sha: GitShaSchema.nullable(),
    version: z.string().min(1).nullable(),
  }),
  after: z.strictObject({
    sha: GitShaSchema.nullable(),
    version: z.string().min(1).nullable(),
  }),
});

export const ReleaseTransitionSchema = z.strictObject({
  schema: z.literal('release-transition/v4', {
    error: 'release-transition-schema-refused: expected release-transition/v4',
  }),
  /** The release invocation; also the name of the delivered file. */
  invocationId: z.string().min(1),
  command: z.enum(['deploy', 'rollback']),
  outcome: ReleaseTransitionOutcomeSchema,
  impact: ReleaseTransitionImpactSchema,
  /** Present when the run failed: the stage it failed in. */
  failedStage: z.string().min(1).nullable(),
  /** Public metadata explicitly selected by the project, never an internal intent fallback. */
  summary: ReleasePublicSummarySchema,
  /** The release's measured evidence; a missing measurement is never a zero. */
  serviceAvailability: ReleaseAvailabilityEvidenceSchema,
  /** The product version, when the project publishes one. */
  product: z.strictObject({
    before: z.string().min(1).nullable(),
    after: z.string().min(1).nullable(),
  }),
  components: z.array(ReleaseTransitionComponentSchema),
  /** What happened, in order: at least the activation and how it ended. */
  stages: z.array(ReleaseTransitionStageSchema),
  at: UtcInstantSchema,
});
export type ReleaseTransition = z.infer<typeof ReleaseTransitionSchema>;
export type ReleaseTransitionComponent = z.infer<typeof ReleaseTransitionComponentSchema>;
