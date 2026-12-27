import { writeOperatorDescriptor } from '../../engine/command-output.ts';
import { runNodeWorkload } from '../workload.ts';
import { RunWorkloadError } from './errors.ts';
import type { WorkloadLaunchRequest, WorkloadLaunchResult } from './launch-contract.ts';
import { currentInstalledGuard } from './launch-guard.ts';
import { ownWorkloadLaunchLifetime, readWorkloadLaunchStdin } from './launch-lifetime.ts';
import { launchResultOf } from './launch-result.ts';

/** What a launch needs from the machine; a test records the calls instead. */
export interface LaunchDeps {
  platform: NodeJS.Platform;
  runWorkload: typeof runNodeWorkload;
  ownLifetime: typeof ownWorkloadLaunchLifetime;
  readStdin: typeof readWorkloadLaunchStdin;
  installedGuard(): Promise<readonly [string] | undefined>;
  /** The payload's bytes belong to the caller: they go to the operator descriptors untouched. */
  onOutput(
    bytes: Uint8Array,
    channel: 'stdout' | 'stderr',
    signal: AbortSignal,
  ): Promise<void>;
}

const realLaunchDeps: LaunchDeps = {
  platform: process.platform,
  runWorkload: runNodeWorkload,
  ownLifetime: ownWorkloadLaunchLifetime,
  readStdin: readWorkloadLaunchStdin,
  installedGuard: currentInstalledGuard,
  onOutput: (bytes, channel, signal) =>
    writeOperatorDescriptor(channel === 'stdout' ? 1 : 2, bytes, signal),
};

/**
 * Runs one launch request to its result.
 *
 * Only a disposable request on Linux can run. Any other mode or platform is handed to the
 * workload runner for its refusal before stdin is read, a lifetime is owned or an admission is
 * taken; a runner that did not refuse there is a defect. A runnable request owns the
 * supervisor's lifetime for exactly the span of the run and releases it however the run ends.
 */
export async function executeLaunch(
  request: WorkloadLaunchRequest,
  deps: LaunchDeps = realLaunchDeps,
): Promise<WorkloadLaunchResult> {
  if (
    request.mode !== 'disposable' ||
    deps.platform !== 'linux' ||
    request.io === 'streaming' ||
    request.io === 'pty'
  ) {
    const outcome = await deps.runWorkload({ ...request, wait: { seconds: 0 } });
    if (outcome.status !== 'refused')
      throw new RunWorkloadError('run-workload-refusal-unavailable');
    return launchResultOf(outcome);
  }
  const waitSeconds = request.waitSeconds ?? 0;
  const lifetime = await deps.ownLifetime(request.timeoutMs + waitSeconds * 1_000);
  try {
    const stdin = await deps.readStdin(request.maxStdinBytes, lifetime.signal);
    const guardCommand = await deps.installedGuard();
    const outcome = await deps.runWorkload({
      ...request,
      wait: { seconds: waitSeconds, extended: lifetime.extend },
      stdin,
      signal: lifetime.signal,
      ...(guardCommand ? { guardCommand } : {}),
      onOutput: deps.onOutput,
    });
    return launchResultOf(outcome);
  } finally {
    await lifetime.close();
  }
}
