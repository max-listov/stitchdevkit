#!/usr/bin/env bun
import { runNodeCommandMain } from '../node/commands/answer.ts';
import { NodeCliUsageError } from '../node/release/cli-arguments.ts';
import { captureHostAppFailureEventFromEnvironment } from './failure-environment.ts';
import type { createHostAppFailureEvents } from './failure-events.ts';

/**
 * systemd runs the capture after a managed unit starts and after it stops. Its answer is the hook's
 * JSON line, a refused invocation included (`capture-refused`), which the journal keeps.
 */
const EVENT_CAPTURE_USAGE =
  'usage: event-capture start|stop <project>/<deployment>/<environment>/<process>\nsystemd runs it from ExecStartPost and ExecStopPost with the unit result in its environment; it prints the captured event as JSON.';

export async function runHostAppsEventCaptureCli(input: {
  args: string[];
  env: Record<string, string | undefined>;
  uid?: number;
  events?: ReturnType<typeof createHostAppFailureEvents>;
  write?: (value: string) => void;
}): Promise<number> {
  const write = input.write ?? ((value: string) => process.stdout.write(value));
  if (input.args.length === 1 && (input.args[0] === '--help' || input.args[0] === '-h'))
    throw new NodeCliUsageError(EVENT_CAPTURE_USAGE, null, true);
  try {
    const result = await captureHostAppFailureEventFromEnvironment(input);
    write(`${JSON.stringify(result)}\n`);
    return result.status === 'unavailable' ? 1 : 0;
  } catch {
    write(`${JSON.stringify({ status: 'unavailable', reason: 'capture-refused' })}\n`);
    return 1;
  }
}

if (import.meta.main)
  await runNodeCommandMain('event-capture', () =>
    runHostAppsEventCaptureCli({
      args: Bun.argv.slice(2),
      env: Bun.env,
    }),
  );
