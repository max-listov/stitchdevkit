import type { WorkloadLaunchRequest } from '../../src/run/workload/launch-contract.ts';

/** A request that satisfies the launch schema; a case overrides the fields it is about. */
export function launchRequest(
  overrides: Partial<WorkloadLaunchRequest> = {},
): WorkloadLaunchRequest {
  return {
    schema: 'node-workload-request/v1',
    label: 'launch-fixture',
    mode: 'disposable',
    executable: '/bin/true',
    args: [],
    cwd: '/tmp',
    scratchRoot: '/tmp',
    timeoutMs: 1_000,
    maxOutputBytes: 1_024,
    maxStdinBytes: 1_024,
    ...overrides,
  };
}
