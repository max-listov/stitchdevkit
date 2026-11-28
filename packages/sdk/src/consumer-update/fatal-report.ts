const CAUSES_KEPT = 8;

/**
 * The line an updater that cannot go on leaves on stderr: its reason and every `cause` beneath
 * it, first and whole. Without it Bun reports the uncaught error as a frame of the minified
 * bundle, and a bounded reader of that stderr keeps the frame instead of the reason.
 */
export function fatalReport(error: unknown): string {
  const reasons: string[] = [];
  let current: unknown = error;
  while (current !== undefined && reasons.length < CAUSES_KEPT) {
    reasons.push(current instanceof Error ? current.message : String(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  return `✗ ${reasons.join(' ← ')}`;
}
