import { z } from 'zod';

/**
 * Why a release stopped at `manual-required`, from a closed list.
 *
 * `recoverySteps` is prose for a person and changes from one version to the next; a
 * program reading the result needs to tell "the policy is manual" from "database changes
 * block the rollback", "the rollback began and did not finish" and "there is no
 * predecessor", because each asks for a different action. Each place that gives up names
 * its own reason; more than one can hold at once, in the order they were reached.
 */
export const ReleaseRecoveryReasonSchema = z.enum([
  /** The declared verification-failure policy for this case is `manual`. */
  'recovery-policy-manual',
  /** The database may have changed, and restoring the predecessor's code does not undo that. */
  'database-changes-block-rollback',
  /** Automatic rollback to the retained predecessor began and did not complete. */
  'rollback-incomplete',
  /** An initial release failed and restoring the pre-DevKit predecessor failed. */
  'initial-restoration-failed',
  /** The candidate never started and the predecessor stop wave did not complete. */
  'candidate-not-started-stop-incomplete',
  /** The candidate's activation did not finish, so neither side can be verified as serving. */
  'activation-unfinished',
  /** The target is published in the node registry and a later step of the attempt failed. */
  'runtime-published-finalisation-failed',
  /** The retained release was activated and today's probes could not verify it. */
  'rollback-current-verification-failed',
  /** Publication was attempted and its readback is unavailable. */
  'runtime-publication-unknown',
  /** A content mutation may be partially applied. */
  'content-partially-applied',
  /** Maintenance exited after a mutation, and verification or publication failed. */
  'database-maintenance-exited-unverified',
  /** The database was left in maintenance after a mutation. */
  'database-maintenance-left-open',
  /** The maintenance evidence could not be read. */
  'database-maintenance-evidence-unavailable',
]);
export type ReleaseRecoveryReason = z.infer<typeof ReleaseRecoveryReasonSchema>;

/**
 * A recorded reason, as an engine reads it back.
 *
 * Attempts outlive the engine that wrote them: a rollback runs the runner of an older release,
 * which then reads attempts a newer engine wrote. A reason added after it is read as
 * `unrecognized` instead of failing the whole attempt, because an attempt that does not parse is
 * one cleanup no longer pins. Writing still takes only the closed list.
 */
export const RecordedRecoveryReasonSchema = z
  .union([ReleaseRecoveryReasonSchema, z.literal('unrecognized')])
  .catch('unrecognized');
export type RecordedRecoveryReason = z.infer<typeof RecordedRecoveryReasonSchema>;
