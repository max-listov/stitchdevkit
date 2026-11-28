import type { ReleaseStageTiming } from '../schema-core.ts';
import type { PrepareOperation } from '../stages/prepare-types.ts';

/**
 * The prepare breakdown, with the part it does not explain named as such.
 *
 * What is measured inside the stage is only part of it, and the variance a reader wants
 * explained can live entirely in the rest. An unaccounted remainder that the reader has to
 * compute is a denominator nobody checks, so it is carried in the list: the part of the stage
 * during which no named operation and no command was running (`accountStage`). The stage less
 * the measured operations is not that number: it counted the whole of the gates and builds as
 * unexplained, and one prepare of 297 s read as 297 s unaccounted.
 */
export function accountedPrepareOperations(run: {
  prepareOperations: readonly PrepareOperation[];
  stageTimings: readonly ReleaseStageTiming[];
}): PrepareOperation[] {
  const stages = run.stageTimings.filter((timing) => timing.id === 'prepare');
  /*
   * The stage's own top-level operations, which follow one another and hold its commands, so
   * that with the remainder they add up to the stage. What the preparation measured and the
   * stage did not spend (builds a prewarm ran) follows them under its own name.
   */
  const named = new Map<string, number>();
  for (const stage of stages)
    for (const operation of stage.operations)
      if (!operation.id.includes('/'))
        named.set(operation.id, (named.get(operation.id) ?? 0) + operation.durationMs);
  const measured =
    named.size === 0
      ? [...run.prepareOperations]
      : [
          ...[...named].map(([id, durationMs]) => ({ id, durationMs })),
          ...run.prepareOperations.filter((operation) => !named.has(operation.id)),
        ];
  const unaccounted = stages.reduce((sum, timing) => sum + timing.unaccountedMs, 0);
  return unaccounted > 0
    ? [...measured, { id: 'unaccounted', durationMs: unaccounted }]
    : measured;
}
