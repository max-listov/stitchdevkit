import { z } from 'zod';
import { type RunBudget, RunBudgetSchema } from './envelope.ts';
import { RunWorkloadError } from './workload/errors.ts';

export interface RunMemoryRequest {
  budget: RunBudget;
  /** Measured inside the shared admission lock, including every target cgroup ancestor. */
  measureAvailableBytes(): Promise<number>;
}

/** Full budgets remain reserved through cleanup, including memory already materialised. */
export function runMemoryRefusal(input: {
  request: RunBudget;
  availableBytes: number;
  held: readonly { budget?: RunBudget }[];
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
    (sum, entry) => sum + (entry.budget?.memoryMb ?? 0) * 1024 * 1024,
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
