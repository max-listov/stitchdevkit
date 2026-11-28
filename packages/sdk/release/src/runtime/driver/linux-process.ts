import { stopOwnedProjectRun } from '../../run/project/project-run-process.ts';
import { releaseRuntimePortLease } from '../port-lease.ts';
import type { RuntimeTargetAdapter } from './drivers.ts';
import { observeProcess } from './linux-process-observe.ts';
import { startProcess } from './linux-process-start.ts';
import {
  type LinuxProcessConfig,
  type ProcessTarget,
  targetIdentity,
} from './linux-process-support.ts';

export function createLinuxRuntimeProcessAdapter(
  input: LinuxProcessConfig,
): RuntimeTargetAdapter<ProcessTarget> {
  return {
    observe: ({ target }) => observeProcess(input, target),
    start: (request) => startProcess(input, request),
    async stop({ target, identity, force, signal }) {
      if (signal.aborted)
        return {
          status: 'unknown',
          identity: null,
          reason: 'stop was cancelled before identity verification',
        };
      if (
        identity.nodeId !== input.nodeId ||
        identity.bootId !== (await input.bootId()) ||
        identity.targetIdentity !== targetIdentity(target)
      )
        return {
          status: 'failed',
          identity: null,
          reason: 'stale-process-owner-identity',
        };
      const [pid, processGroupId, ...birthParts] = identity.startToken.split(':');
      const birth = birthParts.join(':');
      const result = await stopOwnedProjectRun({
        identity: {
          pid: Number(pid),
          processGroupId: Number(processGroupId),
          birth,
          ...(identity.processInstance ? { instance: identity.processInstance } : {}),
        },
        forceAfterTimeout: force,
      });
      if (result !== 'stopped')
        return {
          status: 'failed',
          identity: null,
          reason:
            result === 'graceful-timeout'
              ? 'graceful stop timed out; force requires runtime-force authority'
              : 'process birth identity changed before stop',
        };
      const leaseParts = identity.managerInvocation?.split(':') ?? [];
      if (leaseParts.length === 2) {
        await releaseRuntimePortLease({
          stateRoot: input.stateRoot,
          leaseId: leaseParts[0] ?? '',
          operationId: leaseParts[1] ?? '',
        });
      }
      return { status: 'stopped', identity: null, reason: null };
    },
  };
}
