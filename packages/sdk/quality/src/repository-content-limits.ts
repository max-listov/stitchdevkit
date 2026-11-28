/**
 * How much of a checkout one inspection may read, and who gets to say.
 *
 * These numbers used to be one constant inside the walk, which made them a
 * property of this package rather than of the run. A repository whose retained
 * build output and evidence archives carry it past 64 MiB then got
 * `complete: false`, and every observation built on that walk read `unknown` —
 * honestly, and permanently, because nothing in that answer depended on the
 * repository. The fix was never «read everything»: an unbounded read of a tree
 * nobody measured is how an inspection turns into the incident. It was to let
 * whoever owns the tree say what reading it may cost.
 *
 * So there are two sets of numbers, and they answer different questions.
 * `entries`, `bytes` and `milliseconds` are the price of one run, and the caller
 * pays it. `depth` and `findings` are what the words mean — how deep a tree an
 * inspection still calls inspected, and how much of the answer a receipt is
 * allowed to be — and they stay here. A caller able to raise `depth` would be
 * editing the definition of the verdict while appearing to buy more time.
 *
 * The ceilings exist because a budget with no far end is not a budget. They are
 * written once and read by both schemas below, which guard two different doors:
 * one bounds what a caller may ask for, the other bounds what a receipt may
 * claim it ran under. A receipt outside them is refused as an artefact rather
 * than believed.
 */
import { z } from 'zod';

/** What one inspection costs when the caller says nothing. */
export const REPOSITORY_INSPECTION_LIMITS = {
  entries: 10_000,
  bytes: 64 * 1024 * 1024,
  depth: 48,
  findings: 256,
  milliseconds: 10_000,
};

/**
 * The far end of every budget.
 *
 * `depth` and `findings` sit here at their default values deliberately, not by
 * omission: they are not the caller's to move, so their ceiling is their
 * default. Writing them out anyway lets the receipt schema check all five
 * numbers against one list rather than treating two of them as unbounded.
 */
export const REPOSITORY_INSPECTION_MAXIMUMS = {
  entries: 100_000,
  bytes: 1024 * 1024 * 1024,
  depth: REPOSITORY_INSPECTION_LIMITS.depth,
  findings: REPOSITORY_INSPECTION_LIMITS.findings,
  milliseconds: 60_000,
};

const positiveInteger = z.number().int().positive();

/**
 * What a caller may ask for.
 *
 * Strict, so `depth` and `findings` are refused by name instead of quietly
 * dropped — a limit that was ignored reads exactly like a limit that was
 * applied, and the caller would learn the difference from a verdict rather than
 * from an error.
 */
export const RepositoryInspectionBudgetSchema = z.strictObject({
  entries: positiveInteger.max(REPOSITORY_INSPECTION_MAXIMUMS.entries).optional(),
  bytes: positiveInteger.max(REPOSITORY_INSPECTION_MAXIMUMS.bytes).optional(),
  milliseconds: positiveInteger
    .max(REPOSITORY_INSPECTION_MAXIMUMS.milliseconds)
    .optional(),
});
export type RepositoryInspectionBudget = z.infer<typeof RepositoryInspectionBudgetSchema>;

/**
 * What a receipt states it ran under. All five, none optional: a receipt is read
 * by someone who was not there, and a missing bound would be read as none.
 */
export const RepositoryInspectionLimitsSchema = z.strictObject({
  entries: positiveInteger.max(REPOSITORY_INSPECTION_MAXIMUMS.entries),
  bytes: positiveInteger.max(REPOSITORY_INSPECTION_MAXIMUMS.bytes),
  depth: positiveInteger.max(REPOSITORY_INSPECTION_MAXIMUMS.depth),
  findings: positiveInteger.max(REPOSITORY_INSPECTION_MAXIMUMS.findings),
  milliseconds: positiveInteger.max(REPOSITORY_INSPECTION_MAXIMUMS.milliseconds),
});
export type RepositoryInspectionLimits = z.infer<typeof RepositoryInspectionLimitsSchema>;

/** The caller's request over the defaults, checked as a request and again as the
 * set the receipt will carry. */
export function resolveRepositoryInspectionLimits(
  budget?: RepositoryInspectionBudget,
): RepositoryInspectionLimits {
  const parsed = RepositoryInspectionBudgetSchema.parse(budget ?? {});
  return RepositoryInspectionLimitsSchema.parse({
    ...REPOSITORY_INSPECTION_LIMITS,
    ...parsed,
  });
}
