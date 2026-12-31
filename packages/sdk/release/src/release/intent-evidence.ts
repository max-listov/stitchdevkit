import { z } from 'zod';
import { isAbsolutePath } from '../../../src/absolute-path.ts';
import { canonicalDigestPure } from '../../../src/canonical-digest-pure.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ProjectIdSchema, ReleaseInvocationIdSchema } from '../contract/observation.ts';
import { ReleaseIdentitySchema } from './identity.ts';

const StableIdSchema = z
  .string()
  .min(1)
  .max(160)
  .regex(/^[A-Za-z0-9._:@/-]+$/);
const CanonicalIdsSchema = z
  .array(StableIdSchema)
  .max(64)
  .superRefine((values, context) => {
    const canonical = [...new Set(values)].sort();
    if (
      canonical.length !== values.length ||
      canonical.some((value, index) => value !== values[index])
    ) {
      context.addIssue({ code: 'custom', message: 'ids must be unique and sorted' });
    }
  });

const WorkItemLocatorSchema = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (value) => !isAbsolutePath(value) && !value.split('/').includes('..'),
    'work item locator must stay inside its repository',
  );

/**
 * How many tasks a reader takes from one release. A writer still puts in no more than
 * `MAX_COLLECTED_WORK_ITEMS`: readers of an earlier version refuse a longer list.
 */
const MAX_READ_WORK_ITEMS = 256;

export const ReleaseWorkItemReferenceSchema = z.strictObject({
  projectId: ProjectIdSchema,
  repositoryId: StableIdSchema,
  workItemId: StableIdSchema,
  snapshot: z.strictObject({
    revision: z.string().min(1).max(160),
    sha256: Sha256HexSchema,
    lifecycle: z.enum(['open', 'resolved', 'unknown']),
    capturedAt: UtcInstantSchema,
  }),
  locator: WorkItemLocatorSchema.optional(),
  components: CanonicalIdsSchema.default([]),
  processes: CanonicalIdsSchema.default([]),
});

const ReleaseWorkItemTransitionBodySchema = z.strictObject({
  projectId: ProjectIdSchema,
  repositoryId: StableIdSchema,
  workItemId: StableIdSchema,
  kind: z.enum(['created', 'resolved']),
  occurredAt: UtcInstantSchema,
  snapshot: z.strictObject({
    revision: z.string().min(1).max(160),
    sha256: Sha256HexSchema,
  }),
  locator: WorkItemLocatorSchema.optional(),
  provenance: z.strictObject({
    kind: z.literal('producer-authored'),
    sourceId: StableIdSchema,
  }),
});

function transitionIdentity(
  transition: z.infer<typeof ReleaseWorkItemTransitionBodySchema>,
) {
  const { locator: _locator, ...identity } = transition;
  return identity;
}

type ReleaseWorkItemTransitionInput = z.input<typeof ReleaseWorkItemTransitionBodySchema>;

const ReleaseWorkItemTransitionSchema = ReleaseWorkItemTransitionBodySchema.extend({
  eventId: z.string().regex(/^work-item-transition-[0-9a-f]{64}$/),
}).superRefine((transition, context) => {
  const { eventId, ...body } = transition;
  const expected = `work-item-transition-${canonicalDigestPure(transitionIdentity(body))}`;
  if (eventId !== expected) {
    context.addIssue({
      code: 'custom',
      path: ['eventId'],
      message: 'work item transition identity differs from its canonical evidence',
    });
  }
});
type ReleaseWorkItemTransition = z.infer<typeof ReleaseWorkItemTransitionSchema>;

export function sealReleaseWorkItemTransition(
  input: ReleaseWorkItemTransitionInput,
): ReleaseWorkItemTransition {
  const body = ReleaseWorkItemTransitionBodySchema.parse(input);
  return ReleaseWorkItemTransitionSchema.parse({
    ...body,
    eventId: `work-item-transition-${canonicalDigestPure(transitionIdentity(body))}`,
  });
}

const ReleaseEpochIntervalSchema = z
  .strictObject({
    epochId: StableIdSchema,
    predecessor: ReleaseIdentitySchema.nullable(),
    current: ReleaseIdentitySchema,
    startedAt: UtcInstantSchema,
    endedAt: UtcInstantSchema,
  })
  .refine((interval) => Date.parse(interval.startedAt) <= Date.parse(interval.endedAt), {
    path: ['endedAt'],
    error: 'release epoch must not end before it starts',
  });

export const ReleaseWorkItemTransitionEvidenceSchema = z
  .discriminatedUnion('status', [
    z.strictObject({
      status: z.literal('unknown'),
      reason: z.enum(['not-declared', 'source-unavailable']),
    }),
    z.strictObject({
      status: z.literal('incomplete'),
      reason: z.enum(['missing-predecessor', 'partial-coverage', 'source-unavailable']),
      interval: ReleaseEpochIntervalSchema,
      transitions: z.array(ReleaseWorkItemTransitionSchema).max(128),
    }),
    z.strictObject({
      status: z.literal('complete'),
      interval: ReleaseEpochIntervalSchema,
      transitions: z.array(ReleaseWorkItemTransitionSchema).max(128),
    }),
  ])
  .superRefine((evidence, context) => {
    if (evidence.status === 'unknown') return;
    if (evidence.status === 'complete' && evidence.interval.predecessor === null) {
      context.addIssue({
        code: 'custom',
        path: ['interval', 'predecessor'],
        message: 'complete release epoch evidence requires a predecessor identity',
      });
    }
    if (
      evidence.status === 'incomplete' &&
      evidence.reason === 'missing-predecessor' &&
      evidence.interval.predecessor !== null
    ) {
      context.addIssue({
        code: 'custom',
        path: ['interval', 'predecessor'],
        message: 'missing-predecessor evidence must not name a predecessor identity',
      });
    }
    const canonical = [...evidence.transitions].sort((left, right) => {
      const byTime = left.occurredAt.localeCompare(right.occurredAt);
      return byTime === 0 ? left.eventId.localeCompare(right.eventId) : byTime;
    });
    const seen = new Set<string>();
    for (const [index, transition] of evidence.transitions.entries()) {
      if (seen.has(transition.eventId)) {
        context.addIssue({
          code: 'custom',
          path: ['transitions', index, 'eventId'],
          message: 'work item transition event ids must be unique',
        });
      }
      seen.add(transition.eventId);
      if (canonical[index]?.eventId !== transition.eventId) {
        context.addIssue({
          code: 'custom',
          path: ['transitions', index],
          message: 'work item transitions must be ordered by occurredAt and eventId',
        });
      }
      const occurredAt = Date.parse(transition.occurredAt);
      if (
        occurredAt < Date.parse(evidence.interval.startedAt) ||
        occurredAt > Date.parse(evidence.interval.endedAt)
      ) {
        context.addIssue({
          code: 'custom',
          path: ['transitions', index, 'occurredAt'],
          message: 'work item transition is outside the declared release epoch',
        });
      }
    }
  });
export type ReleaseWorkItemTransitionEvidence = z.infer<
  typeof ReleaseWorkItemTransitionEvidenceSchema
>;

const ReleaseIntentDeclarationV1BodySchema = z.strictObject({
  schemaVersion: z.literal(1),
  purpose: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('not-provided') }),
    z.strictObject({ status: z.literal('declared'), text: z.string().min(1).max(4_096) }),
  ]),
  workItems: z.discriminatedUnion('status', [
    z.strictObject({ status: z.literal('not-provided') }),
    z.strictObject({ status: z.literal('none') }),
    z.strictObject({
      status: z.literal('declared'),
      items: z.array(ReleaseWorkItemReferenceSchema).min(1).max(MAX_READ_WORK_ITEMS),
    }),
  ]),
  provenance: z.strictObject({
    kind: z.literal('human-authored'),
    declaredAt: UtcInstantSchema,
  }),
});

const ReleaseIntentDeclarationV1Schema = ReleaseIntentDeclarationV1BodySchema.extend({
  digest: Sha256HexSchema,
}).superRefine((declaration, context) => {
  const { digest, ...body } = declaration;
  if (canonicalDigestPure(body) !== digest) {
    context.addIssue({
      code: 'custom',
      path: ['digest'],
      message: 'release intent declaration digest differs from its canonical bytes',
    });
  }
});

export const ReleaseIntentDeclarationBodySchema =
  ReleaseIntentDeclarationV1BodySchema.omit({
    schemaVersion: true,
    provenance: true,
  }).extend({
    schemaVersion: z.literal(2),
    provenance: z.strictObject({
      kind: z.enum(['human-authored', 'auto-collected']),
      declaredAt: UtcInstantSchema,
    }),
    workItemTransitions: ReleaseWorkItemTransitionEvidenceSchema,
  });

type ReleaseIntentDeclarationInput = z.input<typeof ReleaseIntentDeclarationBodySchema>;

export const ReleaseIntentDeclarationSchema = ReleaseIntentDeclarationBodySchema.extend({
  digest: Sha256HexSchema,
}).superRefine((declaration, context) => {
  const { digest, ...body } = declaration;
  if (canonicalDigestPure(body) !== digest) {
    context.addIssue({
      code: 'custom',
      path: ['digest'],
      message: 'release intent declaration digest differs from its canonical bytes',
    });
  }
});
export type ReleaseIntentDeclaration = z.infer<typeof ReleaseIntentDeclarationSchema>;

const RetainedReleaseIntentDeclarationSchema = z.union([
  ReleaseIntentDeclarationV1Schema,
  ReleaseIntentDeclarationSchema,
]);

export function sealReleaseIntentDeclaration(
  input: ReleaseIntentDeclarationInput,
): ReleaseIntentDeclaration {
  const body = ReleaseIntentDeclarationBodySchema.parse(input);
  return ReleaseIntentDeclarationSchema.parse({
    ...body,
    digest: canonicalDigestPure(body),
  });
}

const NotProvidedIntentEvidenceShape = { status: z.literal('not-provided') };

const BoundIntentDeliveryShape = {
  relation: z.enum(['intended', 'delivered']),
  invocationId: ReleaseInvocationIdSchema,
  attemptId: z.uuid(),
  sha: GitShaSchema,
  changeSetDigest: Sha256HexSchema.nullable(),
};

export const ReleaseIntentEvidenceSchema = z.discriminatedUnion('status', [
  z.object(NotProvidedIntentEvidenceShape),
  z.object({
    status: z.literal('bound'),
    declaration: RetainedReleaseIntentDeclarationSchema,
    delivery: z.object(BoundIntentDeliveryShape),
  }),
]);
export type ReleaseIntentEvidence = z.infer<typeof ReleaseIntentEvidenceSchema>;

/** Strict producer-side intent evidence envelope; sealed `declaration` stays strict in both. */
export const StrictReleaseIntentEvidenceSchema = z.discriminatedUnion('status', [
  z.strictObject(NotProvidedIntentEvidenceShape),
  z.strictObject({
    status: z.literal('bound'),
    declaration: RetainedReleaseIntentDeclarationSchema,
    delivery: z.strictObject(BoundIntentDeliveryShape),
  }),
]);

export function bindReleaseIntentEvidence(input: {
  declaration?: ReleaseIntentDeclaration;
  relation: 'intended' | 'delivered';
  invocationId?: string | null;
  attemptId: string;
  sha: string;
  changeSetDigest?: string | null;
}): ReleaseIntentEvidence {
  if (!input.declaration) return { status: 'not-provided' };
  if (!input.invocationId) {
    throw new Error('Release intent evidence requires an invocation identity');
  }
  return StrictReleaseIntentEvidenceSchema.parse({
    status: 'bound',
    declaration: input.declaration,
    delivery: {
      relation: input.relation,
      invocationId: input.invocationId,
      attemptId: input.attemptId,
      sha: input.sha,
      changeSetDigest: input.changeSetDigest ?? null,
    },
  });
}

export type ReleaseWorkItemReference = z.infer<typeof ReleaseWorkItemReferenceSchema>;
