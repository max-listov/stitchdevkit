import { z } from 'zod';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import { ReleaseObservationIdentitySchema } from '../contract/observation.ts';
import { NodeReleaseRunSchema } from '../node/release/runs.ts';
import {
  BlockedLogFileSchema,
  EpochBaselineSchema,
  EpochOpenRequestSchema,
  EpochOpenResultSchema,
  ResetOutcomeSchema,
  ResetPreviewSchema,
  UnavailableLogSourceSchema,
} from './baseline-contract.ts';
import { ExtraLogDeclarationSchema } from './declaration-contract.ts';
import { EpochWindowResultSchema } from './window-contract.ts';

/**
 * What `node-epoch` takes and gives back, one request and one response per operation.
 *
 * The command runs as root on the node and the repository side reaches it over ssh, so
 * the two halves share this file and nothing else: a request is flags, a response is one
 * JSON document, and a refusal is a response of its own, never a bare exit code.
 */

/** Project log files beyond the ones the node knows (`extraLogs` of the project's declaration). */
const ExtraLogsSchema = z.array(ExtraLogDeclarationSchema);

/** The flags of each operation. Names are one word: they cross a shell and a flag parser. */
export const NODE_EPOCH_INPUTS = {
  subject: z.strictObject({ identity: ReleaseObservationIdentitySchema }),
  'baseline-read': z.strictObject({ identity: ReleaseObservationIdentitySchema }),
  'baseline-write': z.strictObject({ request: EpochOpenRequestSchema }),
  window: z.strictObject({
    identity: ReleaseObservationIdentitySchema,
    extras: ExtraLogsSchema,
    from: UtcInstantSchema,
  }),
  'reset-preview': z.strictObject({
    identity: ReleaseObservationIdentitySchema,
    extras: ExtraLogsSchema,
  }),
  'reset-execute': z.strictObject({
    identity: ReleaseObservationIdentitySchema,
    extras: ExtraLogsSchema,
    digest: Sha256HexSchema,
  }),
};

export const NodeEpochRequestSchema = z.discriminatedUnion('op', [
  NODE_EPOCH_INPUTS.subject.extend({ op: z.literal('subject') }),
  NODE_EPOCH_INPUTS['baseline-read'].extend({ op: z.literal('baseline-read') }),
  NODE_EPOCH_INPUTS['baseline-write'].extend({ op: z.literal('baseline-write') }),
  NODE_EPOCH_INPUTS.window.extend({ op: z.literal('window') }),
  NODE_EPOCH_INPUTS['reset-preview'].extend({ op: z.literal('reset-preview') }),
  NODE_EPOCH_INPUTS['reset-execute'].extend({ op: z.literal('reset-execute') }),
]);
export type NodeEpochRequest = z.infer<typeof NodeEpochRequestSchema>;

const SubjectResultSchema = z.strictObject({
  schema: z.literal('node-epoch-subject/v1'),
  identity: ReleaseObservationIdentitySchema,
  /** The release the node serves and when it began to. */
  releaseSha: GitShaSchema,
  activatedAt: UtcInstantSchema,
  /** The node's clock: the one that stamps a baseline and cuts a window. */
  hostTime: UtcInstantSchema,
});

const BaselineReadResultSchema = z.strictObject({
  schema: z.literal('node-epoch-baseline/v1'),
  baseline: EpochBaselineSchema.nullable(),
});

const BaselineWriteResultSchema = z.strictObject({
  schema: z.literal('node-epoch-baseline-write/v1'),
  open: EpochOpenResultSchema,
});

/** The fields of a release run an audit reads; the node's event cursors stay on the node. */
const EpochReleaseRunSchema = NodeReleaseRunSchema.pick({
  sha: true,
  state: true,
  startedAt: true,
  lastEventAt: true,
  terminal: true,
  verified: true,
});

/** Releases of the window, or the named reason the node's journal could not give them. */
const ReleaseRunsSchema = z.discriminatedUnion('status', [
  z.strictObject({
    status: z.literal('ok'),
    runs: z.array(EpochReleaseRunSchema),
    /** True when the node's bounded journal cannot vouch for the whole window. */
    gap: z.boolean(),
    coverageStartsAt: UtcInstantSchema.nullable(),
  }),
  z.strictObject({ status: z.literal('unavailable'), reason: z.string().min(1) }),
]);

const ProcessResourceRowSchema = z.strictObject({
  target: z.string(),
  processName: z.string(),
  state: z.string(),
  pid: z.number().int().nullable(),
  restarts: z.number().int().nonnegative(),
  uptimeMs: z.number().nonnegative().nullable(),
  memoryBytes: z.number().nonnegative().nullable(),
  cpuPercent: z.number().nonnegative().nullable(),
  releaseSha: z.string().nullable(),
});

/** Targets with no row are named in `unavailable` with the reason: a missing number is never reported as zero. */
const ResourcesSchema = z.strictObject({
  rows: z.array(ProcessResourceRowSchema),
  unavailable: z.array(z.strictObject({ target: z.string(), reason: z.string() })),
});
export type EpochResources = z.infer<typeof ResourcesSchema>;

const WindowResultSchema = z.strictObject({
  schema: z.literal('node-epoch-window/v1'),
  baseline: EpochBaselineSchema,
  window: EpochWindowResultSchema,
  runs: ReleaseRunsSchema,
  resources: ResourcesSchema,
  /** Log files the declarations name but the node could not list or would not admit. */
  logs: z.strictObject({
    unavailable: z.array(UnavailableLogSourceSchema),
    blocked: z.array(BlockedLogFileSchema),
  }),
});

const ResetPreviewResultSchema = z.strictObject({
  schema: z.literal('node-epoch-reset-preview/v1'),
  preview: ResetPreviewSchema,
});

const ResetExecuteResultSchema = z.strictObject({
  schema: z.literal('node-epoch-reset-execute/v1'),
  outcome: ResetOutcomeSchema,
});

export const NodeEpochRefusalCodeSchema = z.enum([
  'epoch-requires-root',
  'epoch-not-open',
  'epoch-baseline-conflict',
  'epoch-baseline-identity-mismatch',
  'epoch-reset-deploy-lock-held',
  'epoch-reset-blocked-files',
  'epoch-reset-inventory-drift',
  'epoch-serving-release-changed',
  'epoch-open-deploy-lock-held',
  'epoch-subject-deployment-not-on-node',
  'epoch-subject-no-active-release',
  'epoch-subject-manifest-unreadable',
  'epoch-subject-manifest-digest-mismatch',
  'epoch-subject-manifest-identity-mismatch',
]);
export type NodeEpochRefusalCode = z.infer<typeof NodeEpochRefusalCodeSchema>;

const RefusalSchema = z.strictObject({
  schema: z.literal('node-epoch-refusal/v1'),
  code: NodeEpochRefusalCodeSchema,
  detail: z.string().min(1),
});

const NodeEpochResultSchema = z.discriminatedUnion('schema', [
  SubjectResultSchema,
  BaselineReadResultSchema,
  BaselineWriteResultSchema,
  WindowResultSchema,
  ResetPreviewResultSchema,
  ResetExecuteResultSchema,
]);
export type NodeEpochResult = z.infer<typeof NodeEpochResultSchema>;

export const NodeEpochResponseSchema = z.discriminatedUnion('schema', [
  ...NodeEpochResultSchema.options,
  RefusalSchema,
]);
export type NodeEpochResponse = z.infer<typeof NodeEpochResponseSchema>;
export type NodeEpochRefusal = z.infer<typeof RefusalSchema>;
export type NodeEpochSubjectResult = z.infer<typeof SubjectResultSchema>;
export type NodeEpochWindowResult = z.infer<typeof WindowResultSchema>;
