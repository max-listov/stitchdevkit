import { z } from 'zod';
import { TargetBindingStrategySchema } from './release-availability.ts';

/** Structural declaration facts inspected by the availability-measurement policy. */
export const AvailabilityPolicySubjectSchema = z.strictObject({
  targetBindingStrategy: TargetBindingStrategySchema,
  hasAvailabilityMeasurement: z.boolean(),
  availabilityMeasurementNotApplicable: z.string().trim().min(1).optional(),
  hasHttpSurface: z.boolean(),
});
export type AvailabilityPolicySubject = z.infer<typeof AvailabilityPolicySubjectSchema>;

/** Verdict returned by `inspectAvailabilityMeasurementPolicy`. */
export const AvailabilityPolicyVerdictSchema = z.strictObject({
  status: z.enum(['passed', 'warning', 'failed']),
  reason: z.enum([
    'measured',
    'declared-not-applicable',
    'no-http-surface',
    'http-surface-unmeasured',
    'zero-downtime-requires-measurement',
    'conflicting-declaration',
  ]),
  detail: z.string().min(1),
});
export type AvailabilityPolicyVerdict = z.infer<typeof AvailabilityPolicyVerdictSchema>;

/**
 * Evaluate a project's switching strategy and availability-measurement declaration against the
 * standardized availability policy.
 *
 * - Contradictory declarations (`availabilityMeasurement` + `availabilityMeasurementNotApplicable`)
 *   and `zero-downtime` without `availabilityMeasurement` fail.
 * - HTTP-facing applications on `disruptive` switching without `availabilityMeasurement` or an
 *   explicit `availabilityMeasurementNotApplicable` reason emit a warning.
 * - Background workers or bots without an HTTP surface pass without requiring HTTP probing.
 */
export function inspectAvailabilityMeasurementPolicy(
  input: AvailabilityPolicySubject,
): AvailabilityPolicyVerdict {
  const subject = AvailabilityPolicySubjectSchema.parse(input);
  if (
    subject.hasAvailabilityMeasurement &&
    subject.availabilityMeasurementNotApplicable !== undefined
  ) {
    return AvailabilityPolicyVerdictSchema.parse({
      status: 'failed',
      reason: 'conflicting-declaration',
      detail:
        'availabilityMeasurementNotApplicable cannot be declared alongside availabilityMeasurement',
    });
  }
  if (
    subject.targetBindingStrategy === 'zero-downtime' &&
    !subject.hasAvailabilityMeasurement
  ) {
    return AvailabilityPolicyVerdictSchema.parse({
      status: 'failed',
      reason: 'zero-downtime-requires-measurement',
      detail:
        'zero-downtime targetBindingStrategy requires availabilityMeasurement (such as httpAvailabilityMeasurement) to verify zero interruption during switching',
    });
  }
  if (subject.hasAvailabilityMeasurement) {
    return AvailabilityPolicyVerdictSchema.parse({
      status: 'passed',
      reason: 'measured',
      detail: `availabilityMeasurement is declared for ${subject.targetBindingStrategy} switching`,
    });
  }
  if (subject.availabilityMeasurementNotApplicable !== undefined) {
    return AvailabilityPolicyVerdictSchema.parse({
      status: 'passed',
      reason: 'declared-not-applicable',
      detail: `availabilityMeasurement omitted by declaration: ${subject.availabilityMeasurementNotApplicable}`,
    });
  }
  if (subject.hasHttpSurface) {
    return AvailabilityPolicyVerdictSchema.parse({
      status: 'warning',
      reason: 'http-surface-unmeasured',
      detail:
        'project exposes an HTTP surface without availabilityMeasurement; declare httpAvailabilityMeasurement or availabilityMeasurementNotApplicable with a reason',
    });
  }
  return AvailabilityPolicyVerdictSchema.parse({
    status: 'passed',
    reason: 'no-http-surface',
    detail:
      'no HTTP surface declared; availabilityMeasurement is not required for background workers or bots',
  });
}
