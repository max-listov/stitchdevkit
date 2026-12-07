import { z } from 'zod';
import { Sha256HexSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import {
  assertReleaseContentIdentity,
  type ReleaseContentSchema,
} from '../release/content-contract.ts';

export const PublicationSlugSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);

/**
 * `skipped` is not `unknown`, and that distinction is the reason this list grew.
 *
 * A skipped job is a thing the provider knows exactly: a condition said not to run
 * it, and nothing was measured because nothing ran. Recorded as `unknown` it read
 * as "we could not find out", so every green run carried a permanent "we don't
 * know" about a job that had simply been skipped — a reader chasing it finds
 * nothing wrong, and learns to skip the field instead. `unknown` stays for the
 * answers that really are unknown: a conclusion this package does not recognise,
 * and a completed run that reports none at all.
 */
export const PublicationAuthorityStateSchema = z.enum([
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
  'unknown',
]);

const PublicationJobEvidenceShape = {
  id: z.string().min(1).max(128),
  name: z.string().min(1).max(256),
  state: PublicationAuthorityStateSchema,
  url: z.url().max(512).nullable(),
  startedAt: UtcInstantSchema.nullable(),
  completedAt: UtcInstantSchema.nullable(),
};

const PublicationJobEvidenceSchema = z.object(PublicationJobEvidenceShape);
const StrictPublicationJobEvidenceSchema = z.strictObject(PublicationJobEvidenceShape);

const PublicationLaterRunBaseShape = {
  runId: z.string().min(1).max(128),
  attempt: z.number().int().positive(),
  state: PublicationAuthorityStateSchema,
  url: z.url().max(512).nullable(),
  eventAt: UtcInstantSchema.nullable(),
};

/**
 * Another run of the same commit, kept beside the one that answered.
 *
 * A commit can be built more than once, and the second build is not a correction
 * of the first: it is a different history about the same tree. The provider lists
 * them newest-first, so reading "the latest run" makes a succeeded stage go back
 * to running the moment anybody pushes that tree anywhere else — which is what a
 * consumer measured, with the package already in the registry and the stage
 * reading `running` for three minutes.
 *
 * So the run that answered stays the answer and the later one is recorded rather
 * than dropped: a second run that fails is news about the tree, and silently
 * discarding it would trade one wrong answer for another.
 */
export const PublicationLaterRunSchema = z.object({
  ...PublicationLaterRunBaseShape,
  jobs: z.array(PublicationJobEvidenceSchema).max(100).optional(),
});
export const StrictPublicationLaterRunSchema = z.strictObject({
  ...PublicationLaterRunBaseShape,
  jobs: z.array(StrictPublicationJobEvidenceSchema).max(100).optional(),
});

/** One older attempt of the same provider run, retained when a rerun answers. */
export const PublicationPriorAttemptSchema = z.object({
  ...PublicationLaterRunBaseShape,
  jobs: z.array(PublicationJobEvidenceSchema).max(100),
});
export const StrictPublicationPriorAttemptSchema = z.strictObject({
  ...PublicationLaterRunBaseShape,
  jobs: z.array(StrictPublicationJobEvidenceSchema).max(100),
});

const PublicationAuthorityEvidenceBaseShape = {
  state: PublicationAuthorityStateSchema,
  runId: z.string().min(1).max(128).nullable(),
  attempt: z.number().int().positive().nullable(),
  url: z.url().max(512).nullable(),
  eventAt: UtcInstantSchema.nullable(),
};

export const PublicationAuthorityEvidenceShape = {
  ...PublicationAuthorityEvidenceBaseShape,
  jobs: z.array(PublicationJobEvidenceSchema).max(100),
  /**
   * Runs of the same ref this reading replaced, so a superseded one is set aside
   * rather than lost.
   *
   * A ref can be pushed twice for one commit — a release branch repaired with a
   * force push, then deleted and pushed again — and the second run is a newer
   * history of the same thing, not a sibling with an opinion. Measured by the
   * consumer who reported it: for one SHA a run failed at 17:11 and the next
   * succeeded at 17:16, the stage recorded the older failure, and the successful
   * run appeared nowhere at all.
   */
  supersededRuns: z.array(PublicationLaterRunSchema).max(8).default([]),
  /**
   * The other refs' runs this reading did not answer with.
   *
   * A sibling is not a superseded run and must not be filed as one: a superseded
   * run is an older history of the same ref, while a sibling is a different ref
   * that is equally true. Both are evidence, and the record named neither until
   * one was asked for: with three runs on two refs — a branch that failed and
   * then succeeded, and a trunk that succeeded — the branch's successful run was
   * neither the answer nor superseded, so the record named two runs out of three.
   * Reported by the consumer that found the original defect, which is the same
   * class as that one seen from the other side: the superseded failure was kept
   * and the unchosen success was lost.
   */
  siblingRuns: z.array(PublicationLaterRunSchema).max(8).default([]),
};
export const PublicationAuthorityEvidenceSchema = z.object(
  PublicationAuthorityEvidenceShape,
);

const StrictPublicationAuthorityEvidenceShape = {
  ...PublicationAuthorityEvidenceBaseShape,
  jobs: z.array(StrictPublicationJobEvidenceSchema).max(100),
  supersededRuns: z.array(StrictPublicationLaterRunSchema).max(8).default([]),
  siblingRuns: z.array(StrictPublicationLaterRunSchema).max(8).default([]),
};

export const StrictPublicationHeldAuthorityEvidenceSchema = z.strictObject({
  ...StrictPublicationAuthorityEvidenceShape,
  laterRuns: z.array(StrictPublicationLaterRunSchema).max(8).default([]),
  priorAttempts: z.array(StrictPublicationPriorAttemptSchema).max(8).default([]),
});

const PublicationRegistryStateSchema = z.enum([
  'absent',
  'publishing',
  'published',
  'failed',
  'cancelled',
  'unknown',
]);

const PublicationRegistryEvidenceShape = {
  state: PublicationRegistryStateSchema,
  releaseId: z.string().min(1).max(128).nullable(),
  url: z.url().max(512).nullable(),
  eventAt: UtcInstantSchema.nullable(),
  digest: Sha256HexSchema.nullable(),
};
export const PublicationRegistryEvidenceSchema = z.object(
  PublicationRegistryEvidenceShape,
);
export const StrictPublicationRegistryEvidenceSchema = z.strictObject(
  PublicationRegistryEvidenceShape,
);

/** Cross-field invariant check shared by strict and recorded candidate declaration schemas. */
export function refinePublicationCandidateDeclaration(
  value: {
    observerId: string;
    policy: { id: string };
    sha: string;
    version: string;
    releaseContent?: z.infer<typeof ReleaseContentSchema>;
  },
  context: z.RefinementCtx,
): void {
  if (value.observerId !== value.policy.id) {
    context.addIssue({
      code: 'custom',
      path: ['observerId'],
      message: 'candidate observer id must match its policy',
    });
  }
  if (value.releaseContent) {
    try {
      assertReleaseContentIdentity(value.releaseContent, {
        sha: value.sha,
        version: value.version,
      });
    } catch (error) {
      context.addIssue({
        code: 'custom',
        path: ['releaseContent'],
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
