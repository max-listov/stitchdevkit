import { z } from 'zod';

/** 1-based attempt number for reaching a verified release on a target. */
export const ReleaseAttemptNumberSchema = z.number().int().min(1).max(10_000);
export type ReleaseAttemptNumber = z.infer<typeof ReleaseAttemptNumberSchema>;

/** Whether a deployment operation rolled forward (`deploy`) or restored a retained release (`rollback`). */
export const ReleaseOperationCommandSchema = z.enum(['deploy', 'rollback']);
export type ReleaseOperationCommand = z.infer<typeof ReleaseOperationCommandSchema>;

const MigrationNameSchema = z.string().min(1).max(256);

const AppliedMigrationsAuditShape = {
  status: z.literal('applied'),
  count: z.number().int().min(1).max(1024),
  names: z.array(MigrationNameSchema).min(1).max(1024),
};

const NoneMigrationsAuditShape = {
  status: z.literal('none'),
  count: z.literal(0),
  names: z.array(MigrationNameSchema).length(0),
};

const NotApplicableMigrationsAuditShape = {
  status: z.literal('not-applicable'),
  reason: z.enum([
    'no-database-configured',
    'no-database-impact',
    'rollback',
    'publication',
  ]),
};

const NotMeasuredMigrationsAuditShape = {
  status: z.literal('not-measured'),
  reason: z.enum([
    'stage-not-entered',
    'migration-outcome-unknown',
    'adapter-unreported',
  ]),
};

function refineMigrationsAudit(
  audit:
    | { status: 'applied'; count: number; names: string[] }
    | { status: 'none'; count: 0; names: string[] }
    | { status: 'not-applicable'; reason: string }
    | { status: 'not-measured'; reason: string },
  context: z.RefinementCtx,
): void {
  if (audit.status === 'applied' && audit.count !== audit.names.length) {
    context.addIssue({
      code: 'custom',
      path: ['count'],
      message: 'applied migration count must match the number of migration names',
    });
  }
}

/**
 * Audit verdict for database migrations in a release or publication.
 *
 * Distinguishes four states that used to collapse into one boolean or a stage duration:
 * - `applied`: one or more migrations ran and completed (`count === names.length`);
 * - `none`: the migration stage inspected the database and proved zero pending migrations;
 * - `not-applicable`: no database, no database impact, rollback, or package publication;
 * - `not-measured`: migration stage was not entered or failed with an uncertain outcome.
 */
export const ReleaseMigrationsAuditSchema = z
  .discriminatedUnion('status', [
    z.object(AppliedMigrationsAuditShape),
    z.object(NoneMigrationsAuditShape),
    z.object(NotApplicableMigrationsAuditShape),
    z.object(NotMeasuredMigrationsAuditShape),
  ])
  .superRefine(refineMigrationsAudit);
export type ReleaseMigrationsAudit = z.infer<typeof ReleaseMigrationsAuditSchema>;

/** Strict producer-side migrations audit schema. */
export const StrictReleaseMigrationsAuditSchema = z
  .discriminatedUnion('status', [
    z.strictObject(AppliedMigrationsAuditShape),
    z.strictObject(NoneMigrationsAuditShape),
    z.strictObject(NotApplicableMigrationsAuditShape),
    z.strictObject(NotMeasuredMigrationsAuditShape),
  ])
  .superRefine(refineMigrationsAudit);

const NonNegativeMsSchema = z.number().int().nonnegative();

const ReleaseTimingBreakdownShape = {
  scope: z.enum(['deploy-only', 'full-pipeline']),
  /** Node-side deploy, activation and fresh verification duration; null for package publications. */
  deployMs: NonNegativeMsSchema.nullable(),
  /** Measured gate execution duration (source, node and database gates, or publication gate stages). */
  gateMs: NonNegativeMsSchema.nullable(),
  /** Measured build or asset assembly duration. */
  buildMs: NonNegativeMsSchema.nullable(),
  /** Measured source publication or registry/release publishing duration. */
  publishMs: NonNegativeMsSchema.nullable(),
  /** Complete measured duration for `scope`, or null when incomplete. */
  totalMs: NonNegativeMsSchema.nullable(),
};

/**
 * Separates node deployment/activation duration from full-pipeline duration (gates, builds, publish).
 *
 * `scope` states explicitly which clock `totalMs` represents so downstream consumers never compare
 * a deploy-only measurement against a full-pipeline measurement under the same label.
 */
export const ReleaseTimingBreakdownSchema = z.object(ReleaseTimingBreakdownShape);
export type ReleaseTimingBreakdown = z.infer<typeof ReleaseTimingBreakdownSchema>;

/** Strict producer-side timing breakdown schema. */
export const StrictReleaseTimingBreakdownSchema = z.strictObject(
  ReleaseTimingBreakdownShape,
);

const ReleaseOperatorTimingShape = {
  /** Wall-clock milliseconds spent on the operator host before launching on the node. */
  preLaunchMs: NonNegativeMsSchema,
  /** Whether operator-side source or artifact gates executed before launch. */
  includesSourceGates: z.boolean(),
  /** Measured operator-side gate execution milliseconds, or null when none ran. */
  gateMs: NonNegativeMsSchema.nullable(),
  /** Measured operator-side producer build milliseconds, or null when not built on the operator host. */
  buildMs: NonNegativeMsSchema.nullable(),
  /** Measured operator-side source publication milliseconds, or null when not measured. */
  publishMs: NonNegativeMsSchema.nullable(),
};

/**
 * Single-host operator timing passed into the node launcher so node receipts can report full-pipeline
 * totals without cross-host clock skew or double-counting parallel `source-gates` + `prewarm`.
 */
export const ReleaseOperatorTimingSchema = z.object(ReleaseOperatorTimingShape);
export type ReleaseOperatorTiming = z.infer<typeof ReleaseOperatorTimingSchema>;
