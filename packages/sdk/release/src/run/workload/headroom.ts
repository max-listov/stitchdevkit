import { measureReleaseHeadroom } from '../../release/headroom.ts';
import { measureCgroupMemoryRoom } from '../../system/cgroup-memory.ts';
import { sliceCgroupPath } from '../envelope.ts';
import type { RunEnvelopeManager } from '../envelope-stop.ts';
import { RunWorkloadError } from './errors.ts';
import { runWorkloadManagerCommand } from './scope.ts';

/** The tightest target ancestor and host headroom; no caller cgroup is substituted for it. */
export async function measureWorkloadMemory(input: {
  scratchRoot: string;
  unit: string;
  manager: RunEnvelopeManager;
  slice?: string;
}): Promise<number> {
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
