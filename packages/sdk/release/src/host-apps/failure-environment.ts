import { RELEASE_SHA_ENV } from '../contract/environment.ts';
import {
  CaptureEnvironmentSchema,
  type HostAppFailureCaptureResult,
} from './failure-capture.ts';
import { createHostAppFailureEvents } from './failure-events.ts';

export async function captureHostAppFailureEventFromEnvironment(input: {
  args: string[];
  env: Record<string, string | undefined>;
  uid?: number;
  events?: ReturnType<typeof createHostAppFailureEvents>;
}): Promise<HostAppFailureCaptureResult> {
  if ((input.uid ?? process.getuid?.()) !== 0)
    throw new Error('Host app event capture requires root');
  if (input.args.length !== 2)
    throw new Error('Invalid host app event capture invocation');
  const [phase, target] = input.args;
  if (phase !== 'start' && phase !== 'stop')
    throw new Error('Invalid host app event capture phase');
  if (!target || !/^[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9-]+\/[a-z0-9-]+$/.test(target)) {
    throw new Error('Invalid host app event capture target');
  }
  const environment = CaptureEnvironmentSchema.parse({
    invocationId: input.env.INVOCATION_ID,
    releaseSha: input.env[RELEASE_SHA_ENV],
    serviceResult: input.env.SERVICE_RESULT,
    exitCode: input.env.EXIT_CODE,
    exitStatus: input.env.EXIT_STATUS,
  });
  return (input.events ?? createHostAppFailureEvents()).capture({
    phase,
    target,
    environment,
  });
}
