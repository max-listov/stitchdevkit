/**
 * Quote one value so a POSIX shell reproduces it as a single word.
 *
 * Single quotes suppress every expansion, so the only character needing care is
 * the single quote itself: close the literal, emit an escaped quote, reopen.
 */
export function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
