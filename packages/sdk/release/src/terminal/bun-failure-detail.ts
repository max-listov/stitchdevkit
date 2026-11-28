/** The bound on a failure detail read from a Bun process's stderr. */
export const BUN_FAILURE_DETAIL_MAX = 4096;

const SOURCE_FRAME = /^\s*\d+ \| /;
const CARET = /^\s*\^+\s*$/;
const RUNTIME_FOOTER = /^Bun v\d/;
const REASON = /^(?:✗ |error: |\w*Error: )/;
const STACK = /^\s+at /;
const STACK_KEPT = 3;

/**
 * What a reader of a failed Bun process needs, in the order it needs it: each reason with the first
 * frames of its stack, then the progress lines that led there. Bun reports an uncaught error as
 * the source lines around it, and DevKit runs minified bundles whose lines run to tens of
 * thousands of characters, so a bound taken from the start of stderr keeps the source and loses
 * the reason after it. The source frame is never kept. A stderr that names no reason is kept
 * from its end, where a failure is written last.
 */
export function bunFailureDetail(stderr: string, exitCode: number): string {
  const lines = stderr
    .split('\n')
    .filter(
      (line) =>
        line.trim() !== '' &&
        !SOURCE_FRAME.test(line) &&
        !CARET.test(line) &&
        !RUNTIME_FOOTER.test(line),
    );
  const reasons: string[] = [];
  const progress: string[] = [];
  let stack = STACK_KEPT;
  for (const line of lines) {
    if (REASON.test(line)) {
      reasons.push(line);
      stack = 0;
    } else if (STACK.test(line)) {
      if (stack < STACK_KEPT) reasons.push(line);
      stack += 1;
    } else progress.push(line);
  }
  if (reasons.length === 0) {
    const tail = progress.join('\n').slice(-BUN_FAILURE_DETAIL_MAX);
    return tail === '' ? `process-failed:${exitCode}` : tail;
  }
  return [...reasons, ...progress].join('\n').slice(0, BUN_FAILURE_DETAIL_MAX);
}
