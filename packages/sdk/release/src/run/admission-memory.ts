import { z } from 'zod';
import { type RunBudget, RunBudgetSchema } from './envelope-contract.ts';
import { RunWorkloadError } from './workload/errors.ts';

export interface RunMemoryRequest {
  budget: RunBudget;
  /** Measured inside the shared admission lock, including every target cgroup ancestor. */
  measureAvailableBytes(): Promise<number>;
  /** What a holder's scope uses now, by the same count as the free memory; `null` when it cannot be read. */
  measureUsedBytes?(scope: { unit: string }): Promise<number | null>;
}

/**
 * Whether the request fits beside the holders. A holder keeps its whole budget until its scope is
 * cleaned up; the part it uses already is not in the free memory any more, so only the rest is taken
 * from it. A holder whose use cannot be read counts with the whole budget.
 */
export function runMemoryRefusal(input: {
  request: RunBudget;
  availableBytes: number;
  held: readonly { budget?: RunBudget; usedBytes?: number | null }[];
}): { reason: string; detail: string } | null {
  const budget = RunBudgetSchema.parse(input.request);
  const available = z.number().int().nonnegative().parse(input.availableBytes);
  if (input.held.some((entry) => !entry.budget))
    return {
      reason: 'run-admission-memory-unverifiable',
      detail:
        'An active participant declared no memory reservation, so its share of this node is unknown.',
    };
  const requested = budget.memoryMb * 1024 * 1024;
  const held = input.held.reduce(
    (sum, { budget: reserved, usedBytes }) =>
      sum + Math.max(0, (reserved?.memoryMb ?? 0) * 1024 * 1024 - (usedBytes ?? 0)),
    0,
  );
  const required = held + requested;
  if (!Number.isSafeInteger(required))
    throw new RunWorkloadError('run-admission-memory-overflow');
  return available >= required
    ? null
    : {
        reason: 'run-workload-headroom-insufficient',
        detail: `memory: available=${available} B; held=${held} B; requested=${requested} B; required=${required} B`,
      };
}
