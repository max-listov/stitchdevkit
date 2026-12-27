import type { CommandOutcome } from '../../../../src/command.ts';

/** What one host tool may write, stdout and stderr together, before the runner stops it. */
export const RUNTIME_HOST_OUTPUT_MAX_BYTES = 1_048_576;

/**
 * The text a host tool wrote on one channel, untrimmed. Process names, unit descriptions and
 * paths can hold bytes that are not UTF-8; they read with U+FFFD in their place rather than
 * refusing the whole observation.
 */
export function hostOutputText(
  outcome: CommandOutcome,
  channel: 'stdout' | 'stderr',
): string {
  return new TextDecoder().decode(outcome[channel]);
}
