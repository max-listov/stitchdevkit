import type { runFiniteCommand } from '../../../../src/command.ts';
import type { RuntimeTarget } from '../../contract/runtime-owner.ts';
import { hostOutputText, RUNTIME_HOST_OUTPUT_MAX_BYTES } from '../logs/host-output.ts';
import type { RuntimeTargetAdapter } from './drivers.ts';

type OpenTarget = Extract<RuntimeTarget, { kind: 'url-file' }>;

/** Open is deliberately fire-and-forget: closing a run never closes its viewer. */
export function createOpenTargetAdapter(input: {
  platform: NodeJS.Platform;
  command: typeof runFiniteCommand;
}): RuntimeTargetAdapter<OpenTarget> {
  return {
    async observe() {
      return { status: 'stopped', identity: null };
    },
    async start({ target, signal }) {
      const command = input.platform === 'darwin' ? '/usr/bin/open' : '/usr/bin/xdg-open';
      const result = await input.command({
        argv: [command, target.value],
        environment: 'ambient',
        descendants: {
          leave:
            'the viewer the open command starts must keep running after the command returns',
        },
        output: { capture: { maxBytes: RUNTIME_HOST_OUTPUT_MAX_BYTES } },
        signal,
      });
      return result.exitCode === 0
        ? { status: 'ready', identity: null, reason: null }
        : {
            status: 'failed',
            identity: null,
            reason: hostOutputText(result, 'stderr') || 'viewer refused the target',
          };
    },
    async stop() {
      return { status: 'stopped', identity: null, reason: null };
    },
  };
}
