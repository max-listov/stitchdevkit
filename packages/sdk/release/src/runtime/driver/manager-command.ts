import type { CommandOutcome } from '../../../../src/command.ts';
import { hostOutputText } from '../logs/host-output.ts';

/** A manager command that did not exit zero fails with its own words, or with how it ended. */
export function assertRuntimeManagerCommandSucceeded(result: CommandOutcome) {
  if (result.exitCode === 0) return;
  throw new Error(
    hostOutputText(result, 'stderr').trim() ||
      (result.exitCode === null
        ? `manager command terminated by ${result.signal}`
        : `manager command exited ${result.exitCode}`),
  );
}
