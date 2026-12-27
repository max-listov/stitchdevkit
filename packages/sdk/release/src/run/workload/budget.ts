import type { RunBudget } from '../envelope-contract.ts';

/** An operation can narrow every resource bound; node policy alone sets the ceilings. */
export function workloadBudget(
  ceiling: RunBudget,
  requested?: RunBudget,
):
  | { status: 'bounded'; budget: RunBudget }
  | { status: 'refused'; reason: 'run-workload-budget-exceeded'; detail: string } {
  const budget = requested ?? ceiling;
  const resources: readonly (keyof RunBudget)[] = ['memoryMb', 'cpuPercent', 'scratchMb'];
  for (const key of resources) {
    if (budget[key] > ceiling[key])
      return {
        status: 'refused',
        reason: 'run-workload-budget-exceeded',
        detail: `${key}: requested=${budget[key]}; node ceiling=${ceiling[key]}`,
      };
  }
  return { status: 'bounded', budget };
}
