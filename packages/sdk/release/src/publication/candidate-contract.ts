import { z } from 'zod';
import { ReleaseVersionSchema } from '../../../src/release-version.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import {
  ReleasePublicationIdentitySchema,
  StrictReleasePublicationIdentitySchema,
} from '../contract/observation.ts';
import {
  assertReleaseContentIdentity,
  ReleaseContentSchema,
  StrictReleaseContentSchema,
} from '../release/content-contract.ts';
import { ReleaseIntentDeclarationSchema } from '../release/intent-evidence.ts';

const SlugSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);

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
const PublicationAuthorityStateSchema = z.enum([
  'queued',
  'running',
  'succeeded',
  'failed',
  'cancelled',
  'skipped',
  'unknown',
]);
export type PublicationAuthorityState = z.infer<typeof PublicationAuthorityStateSchema>;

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
const PublicationLaterRunSchema = z.object({
  ...PublicationLaterRunBaseShape,
  jobs: z.array(PublicationJobEvidenceSchema).max(100).optional(),
});
const StrictPublicationLaterRunSchema = z.strictObject({
  ...PublicationLaterRunBaseShape,
  jobs: z.array(StrictPublicationJobEvidenceSchema).max(100).optional(),
});

/** One older attempt of the same provider run, retained when a rerun answers. */
const PublicationPriorAttemptSchema = z.object({
  ...PublicationLaterRunBaseShape,
  jobs: z.array(PublicationJobEvidenceSchema).max(100),
});
const StrictPublicationPriorAttemptSchema = z.strictObject({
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

const PublicationAuthorityEvidenceShape = {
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
const PublicationAuthorityEvidenceSchema = z.object(PublicationAuthorityEvidenceShape);

const StrictPublicationAuthorityEvidenceShape = {
  ...PublicationAuthorityEvidenceBaseShape,
  jobs: z.array(StrictPublicationJobEvidenceSchema).max(100),
  supersededRuns: z.array(StrictPublicationLaterRunSchema).max(8).default([]),
  siblingRuns: z.array(StrictPublicationLaterRunSchema).max(8).default([]),
};

/**
 * The same evidence as it is *kept*, which is not the same as what the provider
 * just said.
 *
 * A snapshot is one answer at one instant and has no memory, so it cannot carry a
 * later run — the whole point of that field is what was held before. Two schemas
 * rather than one optional field: the boundary between "what was observed now" and
 * "what this node holds" is exactly where this defect lived, and a single shape for
 * both is what made it easy to overwrite the one with the other.
 */
export const PublicationHeldAuthorityEvidenceSchema = z.object({
  ...PublicationAuthorityEvidenceShape,
  /** Runs of this same commit seen after the one above answered. */
  laterRuns: z.array(PublicationLaterRunSchema).max(8).default([]),
  /** Older attempts of the primary or a later run, kept when its attempt increases. */
  priorAttempts: z.array(PublicationPriorAttemptSchema).max(8).default([]),
});

const StrictPublicationHeldAuthorityEvidenceSchema = z.strictObject({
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
const PublicationRegistryEvidenceSchema = z.object(PublicationRegistryEvidenceShape);
const StrictPublicationRegistryEvidenceSchema = z.strictObject(
  PublicationRegistryEvidenceShape,
);

const PublicationObservationHealthShape = {
  /**
   * How the observation itself is doing — not what it found.
   *
   * `settled` is the fourth value and it exists because the other three are all
   * statements about a live observation: fresh means recently answered, stale
   * means the last answer is older than the budget, unavailable means the
   * provider could not be reached. A candidate with its final answer is none of
   * those, and until this value existed it kept whichever one it happened to
   * end on — so a release that published perfectly reads `stale` forever if the
   * last poll before the answer timed out, and `stale` is the one word that
   * means "this observer is broken".
   */
  status: z.enum(['fresh', 'stale', 'unavailable', 'settled']),
  observedAt: UtcInstantSchema,
  lastSuccessfulAt: UtcInstantSchema.nullable(),
  staleAfterMs: z.number().int().min(1_000).max(3_600_000),
  /**
   * When the next poll is due, and `null` when there will not be one.
   *
   * The third kind of empty: not unknown and not zero, but a quantity this
   * candidate no longer has. A settled candidate that still named a future
   * minute was promising work nobody was going to do.
   */
  nextPollAt: UtcInstantSchema.nullable(),
  consecutiveFailures: z.number().int().nonnegative().max(32),
  detail: z.string().min(1).max(512).nullable(),
};
const PublicationObservationHealthSchema = z.object(PublicationObservationHealthShape);
const StrictPublicationObservationHealthSchema = z.strictObject(
  PublicationObservationHealthShape,
);

const PublicationCandidateSupersessionShape = {
  previousInvocationId: z.uuid(),
  previousSha: GitShaSchema,
  nextInvocationId: z.uuid(),
  nextSha: GitShaSchema,
  reason: z.string().trim().min(1).max(512),
  occurredAt: UtcInstantSchema,
};
export const PublicationCandidateSupersessionSchema = z.object(
  PublicationCandidateSupersessionShape,
);
export const StrictPublicationCandidateSupersessionSchema = z.strictObject(
  PublicationCandidateSupersessionShape,
);
export type PublicationCandidateSupersession = z.infer<
  typeof PublicationCandidateSupersessionSchema
>;

const PublicationCoordinationRetiredShape = {
  reason: z.string().trim().min(1).max(512),
  tagSha: GitShaSchema,
  occurredAt: UtcInstantSchema,
};

const PublicationCoordinationBaseShape = {
  /**
   * The engine that produced this evidence, on the evidence itself.
   *
   * The checkpoint carries a stamp of its own writer, and that was not enough:
   * the same evidence is read through two surfaces — the checkpoint file and the
   * journal, which projects a run from the events the evidence travelled inside —
   * and only the first had the stamp. The consumer that asked for the stamp found
   * this within the hour: through the journal, the surface people actually use to
   * ask "what happened to version X", the answer was an empty `siblingRuns` with
   * nothing to date it by. A stamp on the container answers for the container; a
   * field lives in the data, so the stamp belongs there too.
   */
  writtenByVersion: ReleaseVersionSchema.nullable().default(null),
  schema: z.literal('publication-coordination/v1'),
  intentDigest: Sha256HexSchema,
  policyId: SlugSchema,
};

export const PublicationCoordinationEvidenceSchema = z.object({
  ...PublicationCoordinationBaseShape,
  ci: PublicationHeldAuthorityEvidenceSchema,
  publication: PublicationHeldAuthorityEvidenceSchema,
  registry: PublicationRegistryEvidenceSchema,
  health: PublicationObservationHealthSchema,
  supersededBy: PublicationCandidateSupersessionSchema.optional(),
  /**
   * The candidate was closed without a successor because its version was published from
   * another commit: its tag stands on `tagSha`, not on the declared one.
   */
  retired: z.object(PublicationCoordinationRetiredShape).optional(),
});

export const StrictPublicationCoordinationEvidenceSchema = z.strictObject({
  ...PublicationCoordinationBaseShape,
  ci: StrictPublicationHeldAuthorityEvidenceSchema,
  publication: StrictPublicationHeldAuthorityEvidenceSchema,
  registry: StrictPublicationRegistryEvidenceSchema,
  health: StrictPublicationObservationHealthSchema,
  supersededBy: StrictPublicationCandidateSupersessionSchema.optional(),
  retired: z.strictObject(PublicationCoordinationRetiredShape).optional(),
});
export type PublicationCoordinationEvidence = z.infer<
  typeof PublicationCoordinationEvidenceSchema
>;

const PublicationObserverPolicyShape = {
  schema: z.literal('publication-observer-policy/v1'),
  id: SlugSchema,
  provider: SlugSchema,
  publicationAuthority: z.enum(['provider-registry', 'internal-origin']),
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  ciWorkflow: z.string().min(1).max(128),
  publicationWorkflow: z.string().min(1).max(128),
  pollIntervalMs: z.number().int().min(1_000).max(30_000).default(10_000),
  staleAfterMs: z.number().int().min(5_000).max(3_600_000).default(60_000),
  maxBackoffMs: z.number().int().min(10_000).max(900_000).default(300_000),
  /**
   * How long a failed or cancelled provider run stays open to a rerun of itself.
   *
   * Optional rather than defaulted, so a policy written before the field keeps the
   * intent digest it was declared with; an absent value means
   * `DEFAULT_PUBLICATION_RERUN_WINDOW_MS`, and 0 restores the old "a failure is
   * final at once".
   */
  rerunWindowMs: z.number().int().min(0).max(86_400_000).optional(),
};
const PublicationObserverPolicySchema = z.strictObject(PublicationObserverPolicyShape);
const RecordedPublicationObserverPolicySchema = z.object(PublicationObserverPolicyShape);
export const DEFAULT_PUBLICATION_RERUN_WINDOW_MS = 1_800_000;
export type PublicationObserverPolicy = z.infer<typeof PublicationObserverPolicySchema>;

export const PublicationObserverDefinitionSchema = z.strictObject({
  policy: PublicationObserverPolicySchema,
  identity: StrictReleasePublicationIdentitySchema,
});
export type PublicationObserverDefinition = z.infer<
  typeof PublicationObserverDefinitionSchema
>;

export const PublicationObserverConfigSchema = z
  .strictObject({
    schema: z.literal('publication-observers/v1'),
    observers: z.array(PublicationObserverDefinitionSchema).max(64),
  })
  .superRefine((value, context) => {
    if (
      new Set(value.observers.map((entry) => entry.policy.id)).size !==
      value.observers.length
    ) {
      context.addIssue({
        code: 'custom',
        path: ['observers'],
        message: 'observer ids are unique',
      });
    }
  });

const PublicationCandidateDeclarationBaseShape = {
  schema: z.literal('publication-candidate/v1'),
  observerId: SlugSchema,
  invocationId: z.uuid(),
  sha: GitShaSchema,
  version: z.string().min(1).max(64),
  tag: z.string().min(1).max(128),
  declaredAt: UtcInstantSchema,
  releaseIntent: ReleaseIntentDeclarationSchema.optional(),
};

function refinePublicationCandidateDeclaration(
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

export const PublicationCandidateDeclarationSchema = z
  .strictObject({
    ...PublicationCandidateDeclarationBaseShape,
    identity: StrictReleasePublicationIdentitySchema,
    policy: PublicationObserverPolicySchema,
    releaseContent: StrictReleaseContentSchema.optional(),
  })
  .superRefine(refinePublicationCandidateDeclaration);

const RecordedPublicationCandidateDeclarationSchema = z
  .object({
    ...PublicationCandidateDeclarationBaseShape,
    identity: ReleasePublicationIdentitySchema,
    policy: RecordedPublicationObserverPolicySchema,
    releaseContent: ReleaseContentSchema.optional(),
  })
  .superRefine(refinePublicationCandidateDeclaration);

export type PublicationCandidateDeclaration = z.infer<
  typeof PublicationCandidateDeclarationSchema
>;

export const PublicationAuthoritySnapshotSchema = z.object({
  observedAt: UtcInstantSchema,
  /** Absence is measured by the provider, never inferred from a missing release. */
  tag: z
    .object({ state: z.enum(['absent', 'present']), sha: GitShaSchema.nullable() })
    .optional(),
  ci: PublicationAuthorityEvidenceSchema,
  publication: PublicationAuthorityEvidenceSchema,
  registry: PublicationRegistryEvidenceSchema,
});
export type PublicationAuthoritySnapshot = z.infer<
  typeof PublicationAuthoritySnapshotSchema
>;

export type PublicationObservationHealth = z.infer<
  typeof PublicationObservationHealthSchema
>;

const PublicationCandidateCheckpointBaseShape = {
  schema: z.literal('publication-candidate-checkpoint/v1'),
  intentDigest: Sha256HexSchema,
  lastTransitionKey: Sha256HexSchema.nullable(),
  /**
   * The engine version that last wrote this record.
   *
   * Without it a field added by a newer engine is unreadable in the one way that
   * matters: a default is indistinguishable from a measurement. `siblingRuns: []`
   * says "no sibling runs" when a newer engine wrote the record and "this engine
   * had never heard of siblings" when an older one did, and both read as an empty
   * list. A consumer hit exactly this: it asked a node on the new version to
   * recompute a record, got an empty list, and nearly reported it as a lost run —
   * the record had not been rewritten at all, because a settled candidate is not
   * observed again, and the field had been supplied by the schema at read time.
   * They told the two apart by digging into `updatedAt`.
   *
   * `null` means the record predates this FIELD — not that the writer is unknown
   * and not that it knew nothing. What such a writer knew is answered by the
   * record's date against the release history: a record written one version
   * earlier carries no stamp and yet measured `siblingRuns` honestly, while one
   * written two versions earlier had never heard of them. The consumer who holds
   * such a record pointed this out when a shorter rule was about to be handed
   * out — the short version produces the same false reading this stamp exists to
   * prevent, with the added confidence of having checked.
   */
  writtenByVersion: ReleaseVersionSchema.nullable().default(null),
  updatedAt: UtcInstantSchema,
};

export const PublicationCandidateCheckpointSchema = z.object({
  ...PublicationCandidateCheckpointBaseShape,
  declaration: RecordedPublicationCandidateDeclarationSchema,
  coordination: PublicationCoordinationEvidenceSchema,
  supersedes: PublicationCandidateSupersessionSchema.optional(),
});

export const StrictPublicationCandidateCheckpointSchema = z.strictObject({
  ...PublicationCandidateCheckpointBaseShape,
  declaration: PublicationCandidateDeclarationSchema,
  coordination: StrictPublicationCoordinationEvidenceSchema,
  supersedes: StrictPublicationCandidateSupersessionSchema.optional(),
});

export type PublicationCandidateCheckpoint = z.infer<
  typeof PublicationCandidateCheckpointSchema
>;

const PublicationDiscoveryAttemptShape = {
  schema: z.literal('publication-discovery-attempt/v1'),
  writtenByVersion: ReleaseVersionSchema,
  attemptedAt: UtcInstantSchema,
};

/**
 * The last time an observer asked its registry what had been published.
 *
 * A finished candidate is not observed again, but the observer still has to notice a release
 * nobody declared, and that is a registry read. It is its own record because it is not a fact
 * about a candidate: an observer that never declared one has no checkpoint to carry it. The
 * attempt is written before the read, so a registry that fails is asked again at the next
 * interval, not at the next tick.
 */
export const PublicationDiscoveryAttemptSchema = z.object(
  PublicationDiscoveryAttemptShape,
);
export const StrictPublicationDiscoveryAttemptSchema = z.strictObject(
  PublicationDiscoveryAttemptShape,
);

/**
 * What a tick that changed nothing says: one line naming the candidate and where it stands.
 *
 * The timer starts the observer every ten seconds and a finished or not-yet-due candidate has
 * nothing new to report, yet each start wrote the whole checkpoint — about six kilobytes of
 * JSON, seventeen thousand times a day — into a journal whose readers want to know whether the
 * observer is alive. `nextPollAt` is present on `deferred` only: a settled candidate owes none.
 */
export const PublicationCandidateStateLineSchema = z.object({
  schema: z.literal('publication-candidate-state/v1'),
  status: z.enum(['settled', 'deferred']),
  observerId: SlugSchema,
  version: z.string().min(1).max(64),
  tag: z.string().min(1).max(128),
  observedAt: UtcInstantSchema,
  nextPollAt: UtcInstantSchema.optional(),
});
export type PublicationCandidateStateLine = z.infer<
  typeof PublicationCandidateStateLineSchema
>;

export const PublicationCandidateOutcomeSchema = z.discriminatedUnion('status', [
  z.object({
    schema: z.literal('publication-candidate-outcome/v1'),
    status: z.literal('idle'),
    observerId: SlugSchema,
  }),
  z.object({
    schema: z.literal('publication-candidate-outcome/v1'),
    status: z.literal('declared'),
    checkpoint: PublicationCandidateCheckpointSchema,
  }),
  z.object({
    schema: z.literal('publication-candidate-outcome/v1'),
    status: z.literal('observed'),
    checkpoint: PublicationCandidateCheckpointSchema,
    appended: z.boolean(),
  }),
  z.object({
    schema: z.literal('publication-candidate-outcome/v1'),
    status: z.literal('deferred'),
    checkpoint: PublicationCandidateCheckpointSchema,
  }),
  /*
   * A candidate that has finished, told apart from the three states it is not.
   *
   * `idle` means nothing was ever declared, `deferred` means the next poll is not
   * due yet, and `observed` means the provider was asked. Settled means the
   * question has an answer and will not get another one — published, failed or
   * cancelled — so asking the provider again cannot change it. Without this state
   * a finished candidate was indistinguishable from one still in flight, and the
   * observer kept calling GitHub every ten seconds for seventeen days.
   */
  z.object({
    schema: z.literal('publication-candidate-outcome/v1'),
    status: z.literal('settled'),
    checkpoint: PublicationCandidateCheckpointSchema,
  }),
]);
export type PublicationCandidateOutcome = z.infer<
  typeof PublicationCandidateOutcomeSchema
>;
