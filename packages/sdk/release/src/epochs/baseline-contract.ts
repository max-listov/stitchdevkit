import path from 'node:path';
import { z } from 'zod';
import { ParticipantFieldsSchema } from '../../../quality/src/participant-identity.ts';
import { absolutePath } from '../../../src/absolute-path.ts';
import { canonicalJson } from '../../../src/canonical-serialization.ts';
import {
  GitShaSchema,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../src/wire-primitives.ts';
import {
  type ReleaseObservationIdentity,
  ReleaseObservationIdentitySchema,
} from '../contract/observation.ts';
import { RelativePathSchema } from '../contract/paths.ts';
import { EpochSourceKindSchema } from './window-contract.ts';

/**
 * The machine point of an epoch, one per deployment on the node.
 *
 * `logical-boundary` leaves the logs on disk and only moves the start of the window;
 * `project-logs` means the project's own log files were physically reset at that
 * moment. The node's clock sets `startedAt`: an agent's machine may disagree with
 * the host whose logs the window is cut from.
 */
export const EPOCH_BASELINE_SCHEMA = 'epoch-baseline/v1';

const EpochScopeSchema = z.enum(['logical-boundary', 'project-logs']);

/** Letters, digits, dots, dashes and slashes; no `_`, so the file name derived from it is injective. */
const EpochIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9./-]{0,127}$/);
const CadenceSchema = z.string().regex(/^P[1-9][0-9]{0,3}D$/);

export const EpochBaselineSchema = z.strictObject({
  schema: z.literal(EPOCH_BASELINE_SCHEMA),
  epochId: EpochIdSchema,
  subject: ReleaseObservationIdentitySchema,
  startedAt: UtcInstantSchema,
  releaseSha: GitShaSchema,
  auditNotBefore: UtcInstantSchema,
  cadence: CadenceSchema.optional(),
  scope: EpochScopeSchema,
  openedBy: ParticipantFieldsSchema.optional(),
});
export type EpochBaseline = z.infer<typeof EpochBaselineSchema>;

/** Canonical placement triplet `projectId/deploymentId/environment` for diagnostics. */
export function formatEpochSubjectIdentity(identity: ReleaseObservationIdentity): string {
  return `${identity.projectId}/${identity.deploymentId}/${identity.environment}`;
}

/**
 * Verifies that a baseline belongs to the requested deployment placement.
 * Returns a detail naming both found and requested placements on mismatch, or `null` when they match.
 */
export function describeBaselineIdentityMismatch(
  baseline: EpochBaseline,
  expected: ReleaseObservationIdentity,
): string | null {
  if (canonicalJson(baseline.subject) === canonicalJson(expected)) return null;
  return `active baseline ${baseline.epochId} belongs to ${formatEpochSubjectIdentity(baseline.subject)}, requested ${formatEpochSubjectIdentity(expected)}`;
}

/**
 * What a caller asks the host to record: a baseline without its schema tag. The host stamps
 * `startedAt` and derives `auditNotBefore` from it unless the request states them, as an
 * adoption of an epoch that is already running does.
 *
 * The node tells three requests apart by these fields, so the wire has no extra flag. A
 * repeat names the epoch that is already active and is idempotent. An adoption states
 * `startedAt`; its release is historical and is not compared with the serving one. A new
 * open has neither, and its `releaseSha` must be the release serving when it is written.
 */
export const EpochOpenRequestSchema = EpochBaselineSchema.omit({
  schema: true,
}).partial({ startedAt: true, auditNotBefore: true });
export type EpochOpenRequest = z.infer<typeof EpochOpenRequestSchema>;

export type EpochBaselineField = keyof Omit<EpochBaseline, 'schema'>;

export const EpochOpenResultSchema = z.strictObject({
  schema: z.literal('epoch-open-result/v1'),
  outcome: z.enum(['opened', 'replaced', 'unchanged']),
  baseline: EpochBaselineSchema,
  /** The previous baseline's archive, present when this open replaced one. */
  archived: z.string().startsWith('/').optional(),
});
export type EpochOpenResult = z.infer<typeof EpochOpenResultSchema>;

/** `extraLogs` of a project that does not have node-owned logging: exact files, no globs. */
const ExtraLogKindSchema = z.enum(['app', 'nginx-access', 'nginx-error']);

/**
 * The one variable part an `extraLogs` name may carry: the commit of the release that wrote
 * it, as a project's own release step names the logs of a process it starts per commit
 * (`backend-candidate-{commit}-out.log`). It stands in the file name only and matches 7 to
 * 40 lowercase hex digits; every file it matches is one generation of the declared log.
 */
export const COMMIT_PLACEHOLDER = '{commit}';

export const ExtraLogDeclarationSchema = z
  .strictObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
    kind: ExtraLogKindSchema,
    path: absolutePath('extra log must be absolute'),
    rotations: z.boolean().optional(),
    /** The name carries `{commit}`: the declared log is the family of its per-commit files. */
    perCommit: z.boolean().optional(),
  })
  .refine(
    (declaration) =>
      declaration.perCommit === true
        ? !path.dirname(declaration.path).includes(COMMIT_PLACEHOLDER) &&
          path.basename(declaration.path).split(COMMIT_PLACEHOLDER).length === 2 &&
          declaration.rotations !== true
        : !declaration.path.includes(COMMIT_PLACEHOLDER),
    `a per-commit extra log names ${COMMIT_PLACEHOLDER} once, in its file name, and has no rotations; any other extra log names none`,
  );
export type ExtraLogDeclaration = z.infer<typeof ExtraLogDeclarationSchema>;

/**
 * What a project declares about its epochs, once, on its release project: the logs the
 * node does not own and the script that prints the project's own numbers.
 */
export const EpochsDeclarationSchema = z.strictObject({
  extraLogs: z.array(ExtraLogDeclarationSchema).optional(),
  /** A script, relative to the project root, printing `{"metrics":[{"name","value","unit"}]}`. */
  probe: RelativePathSchema.optional(),
});

const LogFileKindSchema = z.enum([
  'systemd-file',
  'route-access',
  'route-error',
  'route-rotation',
  'extra-app',
  'extra-nginx-access',
  'extra-nginx-error',
  'extra-rotation',
  'extra-commit-generation',
]);
export type LogFileKind = z.infer<typeof LogFileKindSchema>;

/** What a reset does to the file; `read-only` files take part in the window and are never touched. */
const LogFileActionSchema = z.enum(['truncate', 'remove', 'read-only']);
export type LogFileAction = z.infer<typeof LogFileActionSchema>;

const LogFileSchema = z.strictObject({
  path: z.string().startsWith('/'),
  kind: LogFileKindSchema,
  action: LogFileActionSchema,
  /** The process, route or extra log this file belongs to. */
  origin: z.string().min(1),
  dev: z.number().int().nonnegative(),
  ino: z.number().int().nonnegative(),
  uid: z.number().int().nonnegative(),
  gid: z.number().int().nonnegative(),
  mode: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
});
export type LogFile = z.infer<typeof LogFileSchema>;

const LogRefusalReasonSchema = z.enum([
  'path-not-canonical',
  'parent-is-symlink',
  'is-symlink',
  'not-regular-file',
  'hardlinked',
  'never-touch',
  'outside-allowed-roots',
  'foreign-vhost-log',
  'ledger-drift',
]);
export type LogRefusalReason = z.infer<typeof LogRefusalReasonSchema>;

/** A file the project's declarations name but the guards will not admit. */
export const BlockedLogFileSchema = z.strictObject({
  path: z.string(),
  origin: z.string().min(1),
  reason: LogRefusalReasonSchema,
});
export type BlockedLogFile = z.infer<typeof BlockedLogFileSchema>;

/** A source that could not be listed at all; absence here is not the same as zero files. */
export const UnavailableLogSourceSchema = z.strictObject({
  origin: z.string().min(1),
  reason: z.string().min(1),
});
export type UnavailableLogSource = z.infer<typeof UnavailableLogSourceSchema>;

/** A systemd unit whose output lives in journald rather than a file under `<runtimeRoot>/state`. */
const JournalLogSourceSchema = z.strictObject({
  origin: z.string().min(1),
  unit: z.string().min(1),
  namespace: z.string().min(1).nullable(),
});
export type JournalLogSource = z.infer<typeof JournalLogSourceSchema>;

/** A source the deployment declares, whether or not any of its files could be listed. */
const DeclaredLogSourceSchema = z.strictObject({
  origin: z.string().min(1),
  kind: EpochSourceKindSchema,
});

const LogInventorySchema = z.strictObject({
  sources: z.array(DeclaredLogSourceSchema),
  files: z.array(LogFileSchema),
  journals: z.array(JournalLogSourceSchema),
  blocked: z.array(BlockedLogFileSchema),
  unavailable: z.array(UnavailableLogSourceSchema),
});
export type LogInventory = z.infer<typeof LogInventorySchema>;

export const ResetPreviewSchema = z.strictObject({
  schema: z.literal('epoch-reset-preview/v1'),
  files: z.array(LogFileSchema),
  /** Files beside the project's own that no declaration names; shown, never touched. */
  untouched: z.array(z.string()),
  blocked: z.array(BlockedLogFileSchema),
  unavailable: z.array(UnavailableLogSourceSchema),
  digest: Sha256HexSchema,
});
export type ResetPreview = z.infer<typeof ResetPreviewSchema>;

const ResetFileResultSchema = z.strictObject({
  path: z.string(),
  action: LogFileActionSchema,
  done: z.enum(['truncated', 'removed', 'untouched', 'failed', 'not-attempted']),
  /** The post-check: inode kept for a truncate, file gone for a remove. */
  verified: z.boolean(),
  detail: z.string().optional(),
});
export type ResetFileResult = z.infer<typeof ResetFileResultSchema>;

const ResetCheckSchema = z.strictObject({
  subject: z.string().min(1),
  ok: z.boolean(),
  detail: z.string().optional(),
});
export type ResetCheck = z.infer<typeof ResetCheckSchema>;

/** `complete` only when every operation ran and every check passed; anything else says which it is. */
export const ResetOutcomeSchema = z.strictObject({
  schema: z.literal('epoch-reset-outcome/v1'),
  status: z.enum(['complete', 'partial', 'ambiguous']),
  digest: Sha256HexSchema,
  files: z.array(ResetFileResultSchema),
  checks: z.array(ResetCheckSchema),
});
export type ResetOutcome = z.infer<typeof ResetOutcomeSchema>;
