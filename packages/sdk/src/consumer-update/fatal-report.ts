import { failureDescriptions } from '../../release/src/terminal/failure-text.ts';

const CAUSES_KEPT = 8;

/**
 * The line an updater that cannot go on leaves on stderr: its reason and every `cause` beneath
 * it, first and whole. Without it Bun reports the uncaught error as a frame of the minified
 * bundle, and a bounded reader of that stderr keeps the frame instead of the reason.
 */
export function fatalReport(error: unknown): string {
  return `✗ ${[...failureDescriptions(error, CAUSES_KEPT - 1)].join(' ← ')}`;
}
