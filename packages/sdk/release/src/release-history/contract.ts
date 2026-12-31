import { z } from 'zod';
import { ActorSchema } from '../../../src/actor.ts';
import { UtcInstantSchema } from '../../../src/wire-primitives.ts';
import {
  contractBoolean,
  contractGitSha,
  contractInt,
  contractNonEmptyString,
  contractNonNegInt,
  contractString,
  contractUtcInstant,
} from '../contract/node-contract-primitives.ts';
import {
  type ContractShape,
  closedEnum,
  contractArray,
  contractLiteral,
  contractNullable,
  contractObject,
  contractOptional,
  contractPrimitive,
  openEnum,
  type ReaderOf,
  type WriterOf,
} from '../contract/node-contract-shape.ts';
import {
  ReleaseInvocationIdSchema,
  ReleaseRunIdentitySchema,
} from '../contract/observation.ts';
import { ReleaseNodeIdSchema } from '../node/identity.ts';
import { NodeReleaseCommitContract } from './commit-contract.ts';
import { ReleaseFailureNoteContract } from './failure-note-contract.ts';
import { PackageUsesContract } from './package-uses-contract.ts';
import { HTTPS_RELEASE_URL_PATTERN, REPOSITORY_SLUG_PATTERN } from './release-links.ts';
import { UpcomingReleasesContract } from './upcoming-contract.ts';

/** A read of the history over the node's read socket and StitchWire. */
export const NODE_RELEASE_HISTORY_READ = 'node-release-history-read';
const DEFAULT_RELEASE_PAGE = 50;
export const MAX_RELEASE_PAGE = 500;
export const RELEASE_HISTORY_PAGE_SCHEMA_ID = 'release-history/v1';

const NodeReleaseKindContract = closedEnum(['deployment', 'publication']);
/** A deployment put a version on this machine; a publication gave one to a registry. */
export const NodeReleaseKindSchema = NodeReleaseKindContract.writer;
export type NodeReleaseKind = z.infer<typeof NodeReleaseKindSchema>;

const NodeReleaseOutcomeContract = openEnum([
  'not-launched',
  'running',
  'rehearsed',
  'verified',
  'no-op',
  'failed',
  'rejected',
  'abandoned',
  'superseded',
  'unknown',
]);
/**
 * Where a release stands: the last word of its journal, and every one but `running`, `not-launched` and
 * `unknown` ends it. `unknown` is said by a copy only: the machine that launched the release lost the one
 * that makes it, and has not heard from it since.
 */
export const NodeReleaseOutcomeSchema = NodeReleaseOutcomeContract.writer;
export type NodeReleaseOutcome = z.infer<typeof NodeReleaseOutcomeSchema>;

const contractText = () => contractString({ min: 1 });

/** A stage the release went through; `durationMs` is `null` when nobody measured it. */
const NodeReleaseStageContract = contractObject({
  name: contractText(),
  state: openEnum(['running', 'passed', 'failed']),
  durationMs: contractNullable(contractNonNegInt()),
});
export type NodeReleaseStage = WriterOf<typeof NodeReleaseStageContract>;

/** What one unit of the release says of its version, in the words of its changelog. */
const NodeReleaseContentContract = contractObject({
  unit: contractText(),
  version: contractText(),
  summary: contractNullable(contractString()),
  notes: contractNullable(contractString()),
});

/** A task the release was made for. */
const NodeReleaseWorkItemContract = contractObject({
  repositoryId: contractText(),
  /** Its `id`; the name of its file for a task without one, a UUID in a release from before the numbers. */
  workItemId: contractText(),
  /** The name of its file. A release kept by an earlier DevKit has none. */
  file: contractOptional(contractText()),
});

/** How long the release kept its service from answering, at most; `null` when nobody measured it. */
const NodeReleaseAvailabilityContract = contractObject({
  status: openEnum([
    'measured',
    'not-measured',
    'incomplete',
    'observer-failed',
    'unavailable',
  ]),
  interruptionMs: contractNullable(contractNonNegInt()),
});

export const NodeReleaseAvailabilitySchema =
  NodeReleaseAvailabilityContract.writer.strip();

/** Where the time went. `totalMs` is of the whole pipeline or of the deployment alone, as `scope` says. */
const NodeReleaseTimingContract = contractObject({
  scope: contractNullable(openEnum(['deploy-only', 'full-pipeline'])),
  gateMs: contractNullable(contractNonNegInt()),
  buildMs: contractNullable(contractNonNegInt()),
  publishMs: contractNullable(contractNonNegInt()),
  deployMs: contractNullable(contractNonNegInt()),
  totalMs: contractNullable(contractNonNegInt()),
});

/** What became of the database. `count` is `null` when the migrations were not counted, and `reason` says why. */
const NodeReleaseMigrationsContract = contractObject({
  status: openEnum(['applied', 'none', 'not-applicable', 'not-measured']),
  count: contractNullable(contractNonNegInt()),
  names: contractArray(contractText()),
  reason: contractNullable(contractText()),
});

/** What was done after a failure, and why a person is needed when one is. */
const NodeReleaseRecoveryContract = contractObject({
  state: openEnum(['not-needed', 'rolled-back', 'manual-required', 'unavailable']),
  reasons: contractArray(contractText()),
});

export const NodeReleaseRecoverySchema = NodeReleaseRecoveryContract.writer.strip();

/** An actor of a kind this reader has not heard of is one it cannot name. */
const ReleaseActorContract = {
  ...contractPrimitive(ActorSchema, {
    type: 'object',
    properties: { kind: { type: 'string', minLength: 1 } },
    required: ['kind'],
    additionalProperties: true,
  }),
  reader: ActorSchema.catch({ kind: 'unknown' }),
};

const LogReference = contractNonEmptyString(128);

const COMMON_FIELDS = {
  /** The number of the release: the invocation its journal, its log and its receipt carry. */
  id: contractPrimitive(ReleaseInvocationIdSchema, {
    type: 'string',
    minLength: 36,
    maxLength: 36,
  }),
  kind: NodeReleaseKindContract,
  /** The deployment and environment, or the registry and package. */
  identity: contractPrimitive(ReleaseRunIdentitySchema, {
    type: 'object',
    properties: { projectId: { type: 'string', minLength: 1 } },
    required: ['projectId'],
    additionalProperties: true,
  }),
  version: contractNullable(contractText()),
  tag: contractNullable(contractText()),
  sha: contractGitSha(),
  /** What served before it, for a publication the version of the package before it; `null` when nobody knows. */
  previousSha: contractNullable(contractGitSha()),
  command: contractNullable(openEnum(['deploy', 'rollback'])),
  attemptNumber: contractNullable(contractInt({ min: 1 })),
  outcome: NodeReleaseOutcomeContract,
  /** The stage it is in, or the one it stopped at. */
  stage: contractNullable(contractText()),
  /** Why it did not succeed, in the words of the release; `null` for one that did and when nobody said. */
  reason: contractNullable(contractText()),
  actor: contractNullable(ReleaseActorContract),
  startedAt: contractUtcInstant(),
  /** When the last word of it was recorded. */
  updatedAt: contractUtcInstant(),
  finishedAt: contractNullable(contractUtcInstant()),
  durationMs: contractNullable(contractNonNegInt()),
  stages: contractArray(NodeReleaseStageContract),
  availability: contractNullable(NodeReleaseAvailabilityContract),
  timing: contractNullable(NodeReleaseTimingContract),
  migrations: contractNullable(NodeReleaseMigrationsContract),
  recovery: contractNullable(NodeReleaseRecoveryContract),
  /** The first line of the commit; `null` when its repository is not on the machine of the release. */
  commitSubject: contractNullable(contractText()),
  /**
   * How many commits it brought since `previousSha`; `null` for one that goes back, for the first one and when the
   * repository is not there. Absent from a record of an earlier version.
   */
  commitCount: contractOptional(contractNullable(contractNonNegInt())),
  /** Working directory (checkout root) the release was conducted from, when recorded. */
  cwd: contractOptional(contractNullable(contractString({ min: 1, max: 4096 }))),
  /** When the version of a publication came out; `null` while it has not, and when its publisher does not say. */
  publishedAt: contractOptional(contractNullable(contractUtcInstant())),
  /** The stage a release made in parts goes on with, while it stands between two parts. Its outcome is `running`. */
  pausedBefore: contractOptional(contractNullable(contractText())),
  /** The reference its log is read by while it goes on (`node-release-live-log-read`); `null` once it is over. */
  liveLog: contractOptional(contractNullable(LogReference)),
  /** Repository slug (`owner/repo`) the release belongs to, when recorded or verified from release evidence. */
  repository: contractOptional(
    contractNullable(
      contractString({ min: 3, max: 256, pattern: REPOSITORY_SLUG_PATTERN }),
    ),
  ),
  /** Confirmed HTTPS URL of the release page (for example a GitHub Release), when recorded. */
  releaseUrl: contractOptional(
    contractNullable(
      contractString({ min: 8, max: 512, pattern: HTTPS_RELEASE_URL_PATTERN }),
    ),
  ),
};

/**
 * What a release left behind, each by the reference its own reading takes: `node-release-receipt-read` and
 * `node-release-live-log-read`. `log` is the whole log, from the build made ahead to the last stage, of a release that
 * goes on and of one that ended. `null` for what it did not leave, what its machine keeps no longer, and for a
 * publication, whose output nobody keeps.
 */
const NodeReleaseLogsContract = contractObject({
  receipt: contractNullable(LogReference),
  log: contractNullable(LogReference),
});
export type NodeReleaseLogs = WriterOf<typeof NodeReleaseLogsContract>;

const TEXT_FIELDS = {
  /** What the release is for, as its publisher declared it. */
  purpose: contractNullable(contractText()),
  contents: contractArray(NodeReleaseContentContract),
  workItems: contractArray(NodeReleaseWorkItemContract),
  /** The commits it brought, the newest first and 200 at most; `commitCount` counts them all. */
  commits: contractOptional(contractArray(NodeReleaseCommitContract)),
};

const TransferContract = contractObject({
  from: contractText(),
  at: contractUtcInstant(),
});

const ReleaseCopyContract = contractObject({
  /** The machine it was launched from when that is this one; `null` for a copy read from its machine. */
  launchedFrom: contractNullable(
    contractPrimitive(ReleaseNodeIdSchema, { type: 'string', minLength: 1 }),
  ),
  /** When the main record last said something new here; `null` while it was not read. */
  heardAt: contractNullable(contractUtcInstant()),
  /** Since when the launching machine cannot hear how the release goes; `null` while it can. */
  lostAt: contractNullable(contractUtcInstant()),
});

const PLACE_FIELDS = {
  /** The machine it was made on when that is another one than this; `null` for a release of this machine. */
  node: contractNullable(
    contractPrimitive(ReleaseNodeIdSchema, { type: 'string', minLength: 1 }),
  ),
  /** Who handed the record over, and when; `null` when this machine recorded it itself. */
  transferred: contractNullable(TransferContract),
  /** Present on the copy the launching machine keeps, and absent from every other record. */
  copy: contractOptional(contractNullable(ReleaseCopyContract)),
};

/*
 * What lies on disk is read by an earlier version after a rollback, so a field it does not know is passed
 * over, inside a stage as well as beside it.
 */
const STORED_PARTS = {
  availability: NodeReleaseAvailabilitySchema.nullable(),
  timing: NodeReleaseTimingContract.writer.strip().nullable(),
  migrations: NodeReleaseMigrationsContract.writer.strip().nullable(),
  recovery: NodeReleaseRecoverySchema.nullable(),
  stages: z.array(NodeReleaseStageContract.writer.strip()),
  contents: z.array(NodeReleaseContentContract.writer.strip()),
  workItems: z.array(NodeReleaseWorkItemContract.writer.strip()),
  commits: z.array(NodeReleaseCommitContract.writer.strip()).optional(),
};

/** The short record of one release: everything asked of it later but its log and its evidence. */
export const NodeReleaseRecordSchema = contractObject({
  ...COMMON_FIELDS,
  ...TEXT_FIELDS,
})
  .writer.strip()
  .extend(STORED_PARTS);
export type NodeReleaseRecord = z.infer<typeof NodeReleaseRecordSchema>;

/** One release in full. */
export const NodeReleaseSchema = NodeReleaseRecordSchema.extend({
  node: PLACE_FIELDS.node.writer,
  transferred: TransferContract.writer.strip().nullable(),
  copy: ReleaseCopyContract.writer.strip().nullable().optional(),
});
export type NodeRelease = z.infer<typeof NodeReleaseSchema>;

/** One release in a list: its texts are one line, `summary`, and stand beside it when they were asked for. */
export const NodeReleaseSummaryContract = contractObject({
  ...COMMON_FIELDS,
  ...PLACE_FIELDS,
  summary: contractNullable(contractString()),
  purpose: contractOptional(TEXT_FIELDS.purpose),
  contents: contractOptional(TEXT_FIELDS.contents),
  workItems: contractOptional(TEXT_FIELDS.workItems),
  commits: TEXT_FIELDS.commits,
  /** On the release of this machine that was asked for by `id`. */
  logs: contractOptional(NodeReleaseLogsContract),
});
export type NodeReleaseSummaryWriter = WriterOf<typeof NodeReleaseSummaryContract>;
export type NodeReleaseSummary = ReaderOf<typeof NodeReleaseSummaryContract>;
export const NodeReleaseSummarySchema: z.ZodType<NodeReleaseSummary> =
  NodeReleaseSummaryContract.reader;

const opaque = (prefix: string) => new RegExp(`^${prefix}_[A-Za-z0-9_-]{1,256}$`);
const CURSOR_PATTERN = opaque('rhc1');
export const MARK_PATTERN = opaque('rhm1');
export const ReleaseHistoryCursorSchema = z.string().regex(CURSOR_PATTERN);
export const ReleaseHistoryMarkSchema = z.string().regex(MARK_PATTERN);

const NodeReleaseHistoryPageContractDef = contractObject(
  {
    schema: contractLiteral(RELEASE_HISTORY_PAGE_SCHEMA_ID),
    releases: contractArray(NodeReleaseSummaryContract),
    /** Every release that answers the question, of which `releases` is one page. */
    total: contractNonNegInt(),
    /** Asks for the next page of a list; `null` on the last one, and when the question was `after` a mark. */
    nextCursor: contractNullable(contractString({ pattern: CURSOR_PATTERN })),
    /**
     * How far the history had come. Given back as `after`, it asks for what changed since. `null` while the
     * machine keeps no history.
     */
    mark: contractNullable(contractString({ pattern: MARK_PATTERN })),
    /**
     * Whether the answer goes on from the mark that was given. `false` when another history gave it, or this
     * one before it was put back from a copy: the changes then begin with the first. `null` without a mark.
     */
    continued: contractNullable(contractBoolean()),
    /**
     * From this instant nothing the machine recorded is missing. What is older is what its journals still
     * held when the history began and what was handed over. `null` while the machine keeps no history.
     */
    completeSince: contractNullable(contractUtcInstant()),
    /** The start of the oldest release that answers the question. */
    oldestAt: contractNullable(contractUtcInstant()),
    /**
     * Why releases failed, when the question asked for `failureNotes`. On a page of the list: the notes of its
     * releases that stand. After a mark: every note written or withdrawn since, also of a release that is not
     * here. Absent when it was not asked, and from a machine that keeps none.
     */
    failureNotes: contractOptional(contractArray(ReleaseFailureNoteContract)),
    /** The projects of the machine with changes nobody has released, when the question asked for `upcoming`. */
    upcoming: contractOptional(UpcomingReleasesContract),
    /** Who uses the packages the question named in `packages`, and in which version. */
    packages: contractOptional(PackageUsesContract),
    ignoredFields: contractOptional(contractArray(contractNonEmptyString(128))),
  },
  { title: RELEASE_HISTORY_PAGE_SCHEMA_ID },
);
/** `release-history/v1` as a node writes it. */
export type NodeReleaseHistoryPageWriter = WriterOf<
  typeof NodeReleaseHistoryPageContractDef
>;
/** `release-history/v1`: a page of the releases of a machine, as a reader of any version takes it. */
export type NodeReleaseHistoryPage = ReaderOf<typeof NodeReleaseHistoryPageContractDef>;
export const NodeReleaseHistoryPageContract: ContractShape<
  z.ZodType<NodeReleaseHistoryPageWriter>,
  z.ZodType<NodeReleaseHistoryPage>
> = NodeReleaseHistoryPageContractDef;
export const NodeReleaseHistoryPageWriterSchema: z.ZodType<NodeReleaseHistoryPageWriter> =
  NodeReleaseHistoryPageContract.writer;
export const NodeReleaseHistoryPageSchema: z.ZodType<NodeReleaseHistoryPage> =
  NodeReleaseHistoryPageContract.reader;

/** What is asked of the history: which releases, and either a page of the list or what changed after a mark. */
export const NodeReleaseHistoryReadInputSchema = z.strictObject({
  /** One release by its number, whichever machine made it. */
  id: ReleaseInvocationIdSchema.optional(),
  project: z.string().min(1).max(128).optional(),
  kind: NodeReleaseKindSchema.optional(),
  outcomes: z.array(NodeReleaseOutcomeSchema).min(1).max(16).optional(),
  version: z.string().min(1).max(128).optional(),
  /** The releases that started at this instant or after it. */
  since: UtcInstantSchema.optional(),
  /** The releases that started before this instant. */
  until: UtcInstantSchema.optional(),
  /** The releases of another machine that this one keeps, by its name. */
  node: ReleaseNodeIdSchema.optional(),
  /** Those of every machine this one keeps releases of. */
  allNodes: z.boolean().optional(),
  /**
   * Its own and the copies it keeps of others. Without any of the three only its own are answered: a program
   * that does not know of copies takes every release it reads for one of the machine it asked.
   */
  copies: z.boolean().optional(),
  /** Whether each release carries its texts: what it was for, what went into it and its tasks. */
  texts: z.boolean().optional(),
  /**
   * Whether the notes on failures come with the releases. After a mark both are changes of one history, so a page
   * may hold notes alone: it is read again until the mark it gives is the one it was asked with.
   */
  failureNotes: z.boolean().optional(),
  /**
   * Whether to say what waits for a release in the checkouts of the machine. It is no part of the history: it is
   * read from the checkouts at each question and no mark speaks of it. With `project` and `texts` it is one project
   * with the text of its changelog and its commits.
   */
  upcoming: z.boolean().optional(),
  /**
   * Names of packages, to say which version of each the projects of the machine ask for and have installed; with
   * `project`, one of them. Like `upcoming` it is read from the checkouts and is no part of the history.
   */
  packages: z.array(z.string().min(1).max(214)).min(1).max(32).optional(),
  limit: z.int().min(1).max(MAX_RELEASE_PAGE).default(DEFAULT_RELEASE_PAGE),
  /** `nextCursor` of the page before. */
  cursor: ReleaseHistoryCursorSchema.optional(),
  /** `mark` of an earlier page, or `null` for everything there is: the oldest change first. */
  after: ReleaseHistoryMarkSchema.nullable().optional(),
});
export type NodeReleaseHistoryReadInput = z.input<
  typeof NodeReleaseHistoryReadInputSchema
>;

/** A page of the list and a reading of the changes are two questions, and so are one machine, all of them and the copies. */
export const isOneReleaseQuestion = (input: NodeReleaseHistoryReadInput): boolean =>
  !(input.cursor !== undefined && input.after !== undefined) &&
  [input.node !== undefined, input.allNodes === true, input.copies === true].filter(
    Boolean,
  ).length <= 1;

/** A release another keeper hands over: its record and the machine it was made on. */
export const TransferredReleaseSchema = z.strictObject({
  ...NodeReleaseRecordSchema.shape,
  nodeId: ReleaseNodeIdSchema,
});
export type TransferredRelease = z.infer<typeof TransferredReleaseSchema>;

/** What became of the records of one handover. */
export const ReleaseTransferResultSchema = z.object({
  schema: z.literal('release-history-transfer/v1'),
  /** Records the history did not have. */
  added: z.int().min(0),
  /** Records that say something else now: handed over before and replaced, or this machine's own and filled in. */
  updated: z.int().min(0),
  /** Records that told the history nothing new. */
  known: z.int().min(0),
  /** Whether nothing was written because the handover was only tried. */
  dryRun: z.boolean(),
});
export type ReleaseTransferResult = z.infer<typeof ReleaseTransferResultSchema>;
