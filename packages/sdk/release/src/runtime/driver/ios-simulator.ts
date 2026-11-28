import type { runFiniteCommand } from '../../../../src/index.ts';
import type { RuntimeTarget } from '../../contract/runtime-owner.ts';
import { LAUNCHCTL } from '../../supervisor/launchctl-stage.ts';
import { hostOutputText, RUNTIME_HOST_OUTPUT_MAX_BYTES } from '../logs/host-output.ts';
import type { RuntimeAdapterObservation, RuntimeTargetAdapter } from './drivers.ts';

type IosTarget = Extract<RuntimeTarget, { kind: 'ios-expo' }>;

/** Uses a selected Simulator and never shuts the shared device down on close. */
export function createIosSimulatorAdapter(input: {
  nodeId: string;
  bootId: () => Promise<string>;
  command: typeof runFiniteCommand;
  xcrun?: string;
}): RuntimeTargetAdapter<IosTarget> {
  const run = (target: IosTarget, args: string[], signal: AbortSignal) =>
    input.command({
      argv: [input.xcrun ?? '/usr/bin/xcrun', 'simctl', ...args],
      cwd: target.projectRoot,
      environment: 'ambient',
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
      signal,
    });
  const observe = async (
    target: IosTarget,
    signal: AbortSignal,
  ): Promise<RuntimeAdapterObservation> => {
    const printed = await run(
      target,
      ['spawn', target.simulatorUdid, LAUNCHCTL, 'print', 'system'],
      signal,
    );
    if (printed.exitCode !== 0)
      return {
        status: 'unknown',
        identity: null,
        reason:
          hostOutputText(printed, 'stderr') ||
          'Simulator process registry is unavailable',
      };
    const marker = hostOutputText(printed, 'stdout').indexOf(
      `UIKitApplication:${target.bundleId}`,
    );
    const pid =
      marker < 0
        ? undefined
        : hostOutputText(printed, 'stdout')
            .slice(marker, marker + 1_024)
            .match(/\bpid\s*=\s*(\d+)/)?.[1];
    if (!pid) return { status: 'stopped', identity: null };
    const birth = await run(
      target,
      ['spawn', target.simulatorUdid, '/bin/ps', '-o', 'lstart=', '-p', pid],
      signal,
    );
    if (birth.exitCode !== 0 || !hostOutputText(birth, 'stdout').trim())
      return {
        status: 'unknown',
        identity: null,
        reason: 'Simulator application birth identity is unavailable',
      };
    return {
      status: 'running',
      identity: {
        nodeId: input.nodeId,
        bootId: await input.bootId(),
        targetIdentity: `ios-expo:${target.simulatorUdid}:${target.bundleId}`,
        startToken: `${pid}:${hostOutputText(birth, 'stdout').trim()}`,
        managerInvocation: target.simulatorUdid,
        startedAt: null,
      },
    };
  };
  return {
    observe: ({ target, signal }) => observe(target, signal),
    async start({ target, signal }) {
      const boot = await run(target, ['bootstatus', target.simulatorUdid, '-b'], signal);
      if (boot.exitCode !== 0)
        return {
          status: 'failed',
          identity: null,
          reason: hostOutputText(boot, 'stderr') || 'selected Simulator is unavailable',
        };
      if (target.applicationBundlePath) {
        const installed = await run(
          target,
          ['install', target.simulatorUdid, target.applicationBundlePath],
          signal,
        );
        if (installed.exitCode !== 0)
          return {
            status: 'failed',
            identity: null,
            reason: hostOutputText(installed, 'stderr') || 'Simulator install failed',
          };
      }
      const launched = await run(
        target,
        ['launch', target.simulatorUdid, target.bundleId],
        signal,
      );
      if (launched.exitCode !== 0)
        return {
          status: 'failed',
          identity: null,
          reason: hostOutputText(launched, 'stderr') || 'Simulator launch failed',
        };
      const observed = await observe(target, signal);
      return observed.status === 'running'
        ? { status: 'ready', identity: observed.identity, reason: null }
        : {
            status: 'unknown',
            identity: null,
            reason:
              observed.status === 'unknown'
                ? observed.reason
                : 'simctl launch returned but the application is not observable',
          };
    },
    async stop({ target, identity, signal }) {
      if (
        identity.nodeId !== input.nodeId ||
        identity.bootId !== (await input.bootId()) ||
        identity.targetIdentity !== `ios-expo:${target.simulatorUdid}:${target.bundleId}`
      )
        return {
          status: 'failed',
          identity: null,
          reason: 'stale-simulator-application-identity',
        };
      const current = await observe(target, signal);
      if (
        current.status !== 'running' ||
        current.identity.startToken !== identity.startToken
      )
        return {
          status: 'failed',
          identity: null,
          reason: 'Simulator application identity changed before stop',
        };
      const stopped = await run(
        target,
        ['terminate', target.simulatorUdid, target.bundleId],
        signal,
      );
      return stopped.exitCode === 0
        ? { status: 'stopped', identity: null, reason: null }
        : {
            status: 'unknown',
            identity: null,
            reason:
              hostOutputText(stopped, 'stderr') ||
              'Simulator did not confirm application termination',
          };
    },
  };
}
