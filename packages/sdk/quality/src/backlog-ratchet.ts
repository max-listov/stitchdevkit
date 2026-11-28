import { z } from 'zod';
import type { BacklogContractReport } from './backlog-contract-schema.ts';

const NonNegativeIntSchema = z.number().int().nonnegative();

/**
 * Typed ceiling for local backlog debt noted outside actionable `findings`.
 *
 * Cross-repository edges outside this checkout (`externalRelations`) are intentionally excluded:
 * a single checkout cannot verify foreign repositories, so adding a valid handoff reference must
 * never raise a local debt ceiling.
 */
export const BacklogDebtCeilingSchema = z.strictObject({
  outsideFindings: NonNegativeIntSchema.optional(),
  warnings: NonNegativeIntSchema.optional(),
  unsettleableTotal: NonNegativeIntSchema.optional(),
  unsettleableByReason: z.record(z.string().min(1), NonNegativeIntSchema).optional(),
  /** When `unsettleableByReason` is set, unlisted reasons default to limit 0 unless allowed here. */
  allowUnexpectedUnsettleableReasons: z.boolean().optional(),
  unexaminedProseInClosedRecords: NonNegativeIntSchema.optional(),
  unexaminedProseStillMoving: NonNegativeIntSchema.optional(),
  unexaminedProseAlreadyRotted: NonNegativeIntSchema.optional(),
  unexaminedProseDead: NonNegativeIntSchema.optional(),
  unexaminedProsePatterns: NonNegativeIntSchema.optional(),
  proseExecutors: NonNegativeIntSchema.optional(),
  authorlessJournals: NonNegativeIntSchema.optional(),
});
export type BacklogDebtCeiling = z.infer<typeof BacklogDebtCeilingSchema>;

export const BacklogDebtMeasuredSchema = z.strictObject({
  findings: NonNegativeIntSchema,
  outsideFindings: NonNegativeIntSchema,
  externalRelations: NonNegativeIntSchema,
  warnings: NonNegativeIntSchema,
  unsettleableTotal: NonNegativeIntSchema,
  unsettleableByReason: z.record(z.string().min(1), NonNegativeIntSchema),
  unexaminedProseInClosedRecords: NonNegativeIntSchema,
  unexaminedProseStillMoving: NonNegativeIntSchema,
  unexaminedProseAlreadyRotted: NonNegativeIntSchema,
  unexaminedProseDead: NonNegativeIntSchema,
  unexaminedProsePatterns: NonNegativeIntSchema,
  proseExecutors: NonNegativeIntSchema,
  authorlessJournals: NonNegativeIntSchema,
});
export type BacklogDebtMeasured = z.infer<typeof BacklogDebtMeasuredSchema>;

export const BacklogRatchetBreachSchema = z.strictObject({
  metric: z.string().min(1),
  reason: z.string().min(1).optional(),
  actual: NonNegativeIntSchema,
  limit: NonNegativeIntSchema,
});
export type BacklogRatchetBreach = z.infer<typeof BacklogRatchetBreachSchema>;

export const BacklogRatchetVerdictSchema = z.discriminatedUnion('ok', [
  z.strictObject({
    ok: z.literal(true),
    measured: BacklogDebtMeasuredSchema,
  }),
  z.strictObject({
    ok: z.literal(false),
    breaches: z.array(BacklogRatchetBreachSchema).min(1),
    measured: BacklogDebtMeasuredSchema,
  }),
]);
export type BacklogRatchetVerdict = z.infer<typeof BacklogRatchetVerdictSchema>;

export function measureBacklogDebt(
  report: Pick<
    BacklogContractReport,
    | 'findings'
    | 'outsideFindings'
    | 'externalRelations'
    | 'warnings'
    | 'unsettleable'
    | 'unexaminedProseInClosedRecords'
    | 'unexaminedProseStillMoving'
    | 'unexaminedProseAlreadyRotted'
    | 'unexaminedProseDead'
    | 'unexaminedProsePatterns'
    | 'proseExecutors'
    | 'authorlessJournals'
  >,
): BacklogDebtMeasured {
  const unsettleableByReason: Record<string, number> = {};
  for (const item of report.unsettleable) {
    unsettleableByReason[item.reason] = (unsettleableByReason[item.reason] ?? 0) + 1;
  }
  return BacklogDebtMeasuredSchema.parse({
    findings: report.findings.length,
    outsideFindings: report.outsideFindings,
    externalRelations: report.externalRelations,
    warnings: report.warnings.length,
    unsettleableTotal: report.unsettleable.length,
    unsettleableByReason,
    unexaminedProseInClosedRecords: report.unexaminedProseInClosedRecords,
    unexaminedProseStillMoving: report.unexaminedProseStillMoving,
    unexaminedProseAlreadyRotted: report.unexaminedProseAlreadyRotted,
    unexaminedProseDead: report.unexaminedProseDead,
    unexaminedProsePatterns: report.unexaminedProsePatterns,
    proseExecutors: report.proseExecutors,
    authorlessJournals: report.authorlessJournals,
  });
}

/**
 * Evaluate a backlog contract report against a declarative local-debt ratchet.
 * Actionable `findings` must always be zero; every declared ceiling is checked independently so
 * growth in one debt category cannot hide behind a drop in another.
 */
export function evaluateBacklogRatchet(
  report: Parameters<typeof measureBacklogDebt>[0],
  ceilingInput: BacklogDebtCeiling,
): BacklogRatchetVerdict {
  const ceiling = BacklogDebtCeilingSchema.parse(ceilingInput);
  const measured = measureBacklogDebt(report);
  const breaches: BacklogRatchetBreach[] = [];
  if (measured.findings > 0) {
    breaches.push({ metric: 'findings', actual: measured.findings, limit: 0 });
  }
  const scalarChecks: readonly [keyof BacklogDebtMeasured, number | undefined][] = [
    ['outsideFindings', ceiling.outsideFindings],
    ['warnings', ceiling.warnings],
    ['unsettleableTotal', ceiling.unsettleableTotal],
    ['unexaminedProseInClosedRecords', ceiling.unexaminedProseInClosedRecords],
    ['unexaminedProseStillMoving', ceiling.unexaminedProseStillMoving],
    ['unexaminedProseAlreadyRotted', ceiling.unexaminedProseAlreadyRotted],
    ['unexaminedProseDead', ceiling.unexaminedProseDead],
    ['unexaminedProsePatterns', ceiling.unexaminedProsePatterns],
    ['proseExecutors', ceiling.proseExecutors],
    ['authorlessJournals', ceiling.authorlessJournals],
  ];
  for (const [metric, limit] of scalarChecks) {
    if (limit === undefined) continue;
    const actual = measured[metric];
    if (typeof actual === 'number' && actual > limit) {
      breaches.push({ metric, actual, limit });
    }
  }
  if (ceiling.unsettleableByReason !== undefined) {
    const reasons = new Set([
      ...Object.keys(ceiling.unsettleableByReason),
      ...Object.keys(measured.unsettleableByReason),
    ]);
    for (const reason of [...reasons].sort()) {
      const declaredLimit = ceiling.unsettleableByReason[reason];
      if (declaredLimit === undefined && ceiling.allowUnexpectedUnsettleableReasons)
        continue;
      const limit = declaredLimit ?? 0;
      const actual = measured.unsettleableByReason[reason] ?? 0;
      if (actual > limit) {
        breaches.push({ metric: 'unsettleableByReason', reason, actual, limit });
      }
    }
  }
  return breaches.length === 0
    ? { ok: true, measured }
    : { ok: false, breaches, measured };
}
