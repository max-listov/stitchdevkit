import { measureReleaseHeadroom } from '../../release/headroom.ts';
import { measureCgroupMemoryRoom, measureCgroupUse } from '../../system/cgroup-memory.ts';
import type { RunMemoryRequest } from '../admission-memory.ts';
import { sliceCgroupPath } from '../envelope.ts';
import type { RunBudget } from '../envelope-contract.ts';
import type { RunEnvelopeManager } from '../envelope-stop.ts';
import { RunWorkloadError } from './errors.ts';
import { runWorkloadManagerCommand } from './scope.ts';

interface WorkloadPlace {
  scratchRoot: string;
  unit: string;
  manager: RunEnvelopeManager;
  slice?: string;
}

/** What an admission asks of the node's memory for a budget in a place, the use of other holders included. */
export function workloadMemoryRequest(
  budget: RunBudget,
  place: WorkloadPlace,
): RunMemoryRequest {
  const { slice } = place;
  return {
    budget,
    measureAvailableBytes: () => measureWorkloadMemory(place),
    ...(slice === undefined
      ? {}
      : {
          measureUsedBytes: ({ unit }) =>
            measureCgroupUse(`/${sliceCgroupPath(slice)}/${unit}`),
        }),
  };
}

/** The tightest target ancestor and host headroom; no caller cgroup is substituted for it. */
async function measureWorkloadMemory(input: WorkloadPlace): Promise<number> {
  let targetGroup: string;
  if (input.slice) targetGroup = `/${sliceCgroupPath(input.slice)}`;
  else {
    const target = await runWorkloadManagerCommand(
      { unit: input.unit, manager: input.manager, phase: 'pending' },
      ['show', 'app.slice', '--property=ControlGroup', '--value'],
    );
    targetGroup = new TextDecoder().decode(target.stdout).trim();
    if (target.exitCode !== 0 || !targetGroup.startsWith('/'))
      throw new RunWorkloadError(
        'run-workload-headroom-unreadable',
        'The user manager did not identify the target cgroup.',
      );
  }
  const ancestors = await measureCgroupMemoryRoom({
    group: targetGroup,
    includeRoot: true,
    strict: true,
  });
  if (ancestors.status === 'unavailable')
    throw new RunWorkloadError(
      'run-workload-headroom-unreadable',
      `${ancestors.path}: ${ancestors.reason}`,
    );
  const measured = await measureReleaseHeadroom(input.scratchRoot, {
    ...(input.slice ? { slice: input.slice } : {}),
    own: null,
  });
  return ancestors.status === 'limited'
    ? Math.min(measured.availableMemoryBytes, ancestors.headroomBytes)
    : measured.availableMemoryBytes;
}
