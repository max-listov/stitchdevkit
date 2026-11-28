import { canonicalJson } from '../../../../src/index.ts';
import { runStageCommand, type StageCapture } from '../../engine/command.ts';
import {
  createHostAppsControlInvocation,
  type HostAppsControlInvocation,
  type HostAppsControlOptions,
} from '../control-options.ts';
import type { HostAppProcessInstance } from '../process-instance.ts';
import type { HostAppsSleep } from '../read-options.ts';
import type { HostAppsPm2ControlResult } from './contract.ts';
import { type Pm2HostProcess, pm2HostInstance, samePm2HostInstance } from './process.ts';
import { restartObservedPm2Process } from './restart.ts';
import {
  canControlPm2Process,
  type Pm2ManagerScope,
  pm2ProcessScope,
  samePm2ProcessScope,
} from './scope.ts';
import { createPm2InventoryReader, type Pm2InventoryReader } from './scoped-inventory.ts';
/**
 * Restart one manifest-authorized PM2 process without exposing PM2 ids or
 * commands to the caller. Selection and mutation are separated by a second
 * manager read, and the expected immutable release binding is checked on both
 * sides of that fence.
 */
export function createBoundedPm2Controller(
  input: {
    capture?: StageCapture;
    pm2Command?: string;
    sleep?: HostAppsSleep;
    scopes?: readonly Pm2ManagerScope[];
    inventory?: Pm2InventoryReader;
  } = {},
) {
  const capture: StageCapture = input.capture ?? runStageCommand;
  const pm2 = input.pm2Command ?? 'pm2';
  const inventory = input.inventory ?? createPm2InventoryReader(input);

  async function readProcesses(options: HostAppsControlOptions) {
    const read = await inventory(options);
    return read.status === 'ok' && read.rejected.length === 0 ? read.processes : null;
  }

  function resolve(
    processes: readonly Pm2HostProcess[],
    request: {
      processName: string;
      expectedReleaseSha: string;
      expectedReleaseRoot: string;
      expectedInstance?: HostAppProcessInstance;
    },
  ):
    | { status: 'ok'; process: Pm2HostProcess }
    | { status: 'not-found' | 'ambiguous-target' | 'stale-revision' } {
    const expectedScope =
      request.expectedInstance?.kind === 'pm2'
        ? request.expectedInstance.scope
        : undefined;
    const matches = processes.filter((process) => {
      const scope = pm2ProcessScope(process);
      return (
        process.name === request.processName &&
        (!expectedScope ||
          (scope?.managerScope === expectedScope.managerScope &&
            scope?.osUid === expectedScope.osUid))
      );
    });
    if (matches.length === 0) return { status: 'not-found' };
    if (matches.length > 1) return { status: 'ambiguous-target' };
    const matched = matches[0];
    if (!matched) return { status: 'not-found' };
    if (
      matched.pm2_env.DEVKIT_RELEASE_SHA !== request.expectedReleaseSha ||
      matched.pm2_env.DEVKIT_RELEASE_ROOT !== request.expectedReleaseRoot
    ) {
      return { status: 'stale-revision' };
    }
    if (
      request.expectedInstance &&
      canonicalJson(request.expectedInstance) !== canonicalJson(pm2HostInstance(matched))
    )
      return { status: 'stale-revision' };
    return { status: 'ok', process: matched };
  }

  async function restart(
    request: {
      processName: string;
      expectedReleaseSha: string;
      expectedReleaseRoot: string;
      expectedInstance?: HostAppProcessInstance;
    },
    options: HostAppsControlOptions = {},
  ): Promise<HostAppsPm2ControlResult> {
    const control = createHostAppsControlInvocation(options);
    try {
      return await restartUnderInvocation(request, control);
    } catch (error) {
      if (control.signal.aborted) return control.cancelled();
      throw error;
    } finally {
      control.close();
    }
  }

  async function restartUnderInvocation(
    request: {
      processName: string;
      expectedReleaseSha: string;
      expectedReleaseRoot: string;
      expectedInstance?: HostAppProcessInstance;
    },
    control: HostAppsControlInvocation,
  ): Promise<HostAppsPm2ControlResult> {
    const firstRead = await readProcesses(control);
    if (!firstRead) return { status: 'failed' };
    const selected = resolve(firstRead, request);
    if (selected.status !== 'ok') return selected;
    if (!canControlPm2Process(selected.process))
      return { status: 'unsupported-contract' };
    const fencedRead = await readProcesses(control);
    if (!fencedRead) return { status: 'failed' };
    const fenced = resolve(fencedRead, request);
    if (
      fenced.status !== 'ok' ||
      !samePm2HostInstance(selected.process, fenced.process)
    ) {
      return { status: 'stale-revision' };
    }
    return restartObservedPm2Process({
      command: pm2,
      capture,
      selected: fenced.process,
      control,
      sleep: input.sleep,
      readCandidate: async () => {
        const currentRead = await readProcesses(control);
        if (!currentRead) return null;
        const current = resolve(
          currentRead.filter((process) => samePm2ProcessScope(fenced.process, process)),
          {
            processName: request.processName,
            expectedReleaseSha: request.expectedReleaseSha,
            expectedReleaseRoot: request.expectedReleaseRoot,
          },
        );
        return current.status === 'ok' ? current.process : null;
      },
    });
  }

  return { restart };
}
