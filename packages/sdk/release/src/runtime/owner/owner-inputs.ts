import { z } from 'zod';
import { Sha256HexSchema } from '../../../../src/wire-primitives.ts';
import {
  RuntimeDefinitionSchema,
  RuntimeIdSchema,
  RuntimeProposalSchema,
} from '../../contract/runtime-owner.ts';
import { LOG_FOLLOW_MAX_PAGE_BYTES } from '../../log-follow/policy.ts';
import {
  DevStandPinInputSchema,
  DevStandUnpinInputSchema,
} from '../../node/dev-stands/contract.ts';
import { NodeJobArgumentsSchema } from '../../node/job/node-job-contract.ts';

/**
 * Which channel of a target's own output is being followed.
 *
 * Support is declared by the kind rather than assumed, because the sources are
 * genuinely different: launchd can write two independent files with no shared
 * clock and no shared numbering, so a time-ordered merge of them would be an
 * invention — and an invented order is the same false green as an invented
 * verdict, only about which line came first. Those targets offer `out` and `err`.
 * A kind whose source is already one stream with real timestamps offers
 * `combined`.
 */
export const RuntimeTargetLogStreamSchema = z.enum(['out', 'err', 'combined']);

export type RuntimeTargetLogStream = z.infer<typeof RuntimeTargetLogStreamSchema>;

export const RequestSchema = z.strictObject({ requestId: z.uuid() });

export const DefinitionIdSchema = RequestSchema.extend({
  definitionId: RuntimeIdSchema,
}).strict();

export const CatalogRevisionSchema = z.number().int().nonnegative();

export const DescribeOutputSchema = z.strictObject({
  catalogRevision: CatalogRevisionSchema,
  definition: RuntimeDefinitionSchema.nullable(),
});

export const SearchInputSchema = RequestSchema.extend({
  query: z.string().max(256),
}).strict();

export const SearchOutputSchema = z.strictObject({
  catalogRevision: CatalogRevisionSchema,
  definitions: z.array(RuntimeDefinitionSchema),
});

export const MutationInputSchema = RequestSchema.extend({
  expectedCatalogRevision: CatalogRevisionSchema,
  definition: RuntimeDefinitionSchema,
}).strict();

export const RemoveInputSchema = DefinitionIdSchema.extend({
  expectedCatalogRevision: CatalogRevisionSchema,
  expectedDefinitionRevision: z.number().int().positive(),
}).strict();

export const ProposeInputSchema = RequestSchema.extend({
  proposal: RuntimeProposalSchema.omit({ id: true, status: true }),
}).strict();

export const ExternalReviewInputSchema = RequestSchema.extend({
  targetId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.@:-]{0,127}$/),
  observationId: z.string().min(1).max(256),
}).strict();

export const ExternalCloseInputSchema = RequestSchema.extend({
  intentId: z.uuid(),
}).strict();

export const PlanInputSchema = DefinitionIdSchema.extend({
  expectedDefinitionRevision: z.number().int().positive(),
}).strict();

export const StartInputSchema = DefinitionIdSchema.extend({
  expectedDefinitionRevision: z.number().int().positive(),
  expectedPlanDigest: Sha256HexSchema,
}).strict();

export const RuntimeDesiredStateSchema = z.enum(['running', 'stopped']);

export const TransitionInputSchema = DefinitionIdSchema.extend({
  expectedCatalogRevision: CatalogRevisionSchema,
  expectedDefinitionRevision: z.number().int().positive(),
  desired: RuntimeDesiredStateSchema,
}).strict();

export const TransitionExecuteInputSchema = TransitionInputSchema.extend({
  expectedPreviewDigest: Sha256HexSchema,
}).strict();

export const RestartInputSchema = DefinitionIdSchema.extend({
  expectedCatalogRevision: CatalogRevisionSchema,
  expectedDefinitionRevision: z.number().int().positive(),
}).strict();

export const RestartExecuteInputSchema = RestartInputSchema.extend({
  expectedPreviewDigest: Sha256HexSchema,
}).strict();

export const OperationInputSchema = RequestSchema.extend({
  operationId: z.uuid(),
}).strict();

export const LogsInputSchema = RequestSchema.extend({
  operationId: z.uuid(),
  actionId: RuntimeIdSchema,
  after: z
    .string()
    .regex(/^b:\d+$/)
    .optional(),
  maxBytes: z.number().int().min(1).max(1_048_576),
  maxLines: z.number().int().min(1).max(1_000),
}).strict();

export const TargetLogsInputSchema = RequestSchema.extend({
  /**
   * The target, addressed either through a declaration or through a sighting.
   *
   * Two forms because they answer two different questions, and for a whole release
   * only the first existed: to read the output of something running on this node
   * you first had to declare that you manage it. Those are separate questions and
   * the second one is not the one a person asks when they want to see a log.
   * `observed-targets` had already started handing out an `observationId` — the
   * close path took one — and the log path was the half still reachable only
   * through a name somebody had registered.
   *
   * Exactly one of the two, never both: a request carrying both would have a
   * precedence rule, and a precedence rule settles quietly which of two things the
   * caller asked for. The same reason `after` and `from: 'end'` refuse each other
   * three fields below.
   */
  definitionId: RuntimeIdSchema.optional(),
  actionId: RuntimeIdSchema.optional(),
  /** A sighting from `observed-targets`; short-lived, and it says so when it expires. */
  observationId: z.string().min(1).max(256).optional(),
  stream: RuntimeTargetLogStreamSchema,
  /* Opaque on purpose: it carries the source's identity, not only a position. */
  after: z.string().min(1).max(256).optional(),
  /**
   * Which end a page with no cursor starts at; `start` when it is not said.
   *
   * The default is the beginning of the source and stays there, because that is
   * what reading a log means and existing callers rely on it. It is nonetheless the
   * wrong end for the question a panel asks. Measured on a live service: a page
   * ceiling of 262144 bytes against a file of 1030622 meant the first page held
   * lines fifteen hours old, and now was four pages away.
   */
  from: z.enum(['start', 'end']).optional(),
  maxBytes: z.number().int().min(1).max(1_048_576),
  maxLines: z.number().int().min(1).max(1_000),
})
  .strict()
  /*
   * Two starting points in one request is a caller mistake, not a precedence
   * question to be settled quietly: whichever we chose, the other would be ignored
   * and the reader would believe they asked for it.
   */
  .refine((value) => value.after === undefined || value.from !== 'end', {
    error: 'a page cannot start both at a cursor and at the end of the source',
  })
  .refine(
    (value) =>
      (value.observationId !== undefined) !==
      (value.definitionId !== undefined && value.actionId !== undefined),
    {
      error:
        'a target is addressed either by definitionId and actionId or by observationId, and exactly one of the two',
    },
  );

/** The page a followed log is sent in; the first one is the newest page unless `from` says `start`. */
export const TargetLogsFollowInputSchema = TargetLogsInputSchema.refine(
  (value) => value.maxBytes <= LOG_FOLLOW_MAX_PAGE_BYTES,
  { error: `a page of a followed log is at most ${LOG_FOLLOW_MAX_PAGE_BYTES} bytes` },
);

export const ObserveInputSchema = OperationInputSchema.extend({
  afterSequence: z.number().int().nonnegative().optional(),
}).strict();

export const JobInputSchema = RequestSchema.extend({ jobId: z.uuid() }).strict();

export const JobObserveInputSchema = JobInputSchema.extend({
  afterSequence: z.number().int().nonnegative().optional(),
}).strict();

/*
 * A name and its declared arguments, and no field that could hold a command.
 *
 * That absence is the design and not an omission: rights on a node are fixed by
 * what the node declared it can run, never by a string the caller sends. There is
 * nowhere here to put one, which is stronger than validating one away.
 */
export const JobStartInputSchema = RequestSchema.extend({
  name: z
    .string()
    .regex(/^[a-z][a-z0-9-]*$/)
    .max(64),
  arguments: NodeJobArgumentsSchema.default({}),
}).strict();

export const DevStandPinRequestSchema = RequestSchema.extend(
  DevStandPinInputSchema.shape,
).strict();

export const DevStandUnpinRequestSchema = RequestSchema.extend(
  DevStandUnpinInputSchema.shape,
).strict();

export const OpenChoiceInputSchema = OperationInputSchema.extend({
  runId: z.uuid(),
  actionId: RuntimeIdSchema,
  endpointId: RuntimeIdSchema,
  viewer: z.enum(['browser', 'copy']),
}).strict();

export const CatalogSchema = z.strictObject({
  schema: z.literal('runtime-catalog/v1'),
  revision: CatalogRevisionSchema,
  definitions: z.array(RuntimeDefinitionSchema),
  proposals: z.array(RuntimeProposalSchema),
});

export const CatalogOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    catalogRevision: CatalogRevisionSchema,
    definition: RuntimeDefinitionSchema,
  }),
  z.strictObject({
    status: z.enum(['not-found', 'stale-revision', 'already-exists']),
    catalogRevision: CatalogRevisionSchema,
  }),
]);

export const RemoveOutcomeSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('removed'),
    catalogRevision: CatalogRevisionSchema,
    definition: RuntimeDefinitionSchema,
  }),
  z.strictObject({
    status: z.enum(['not-found', 'stale-revision']),
    catalogRevision: CatalogRevisionSchema,
  }),
]);
