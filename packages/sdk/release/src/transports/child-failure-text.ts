/** The most a refusal quotes of a child's error output. */
const CHILD_FAILURE_MAX_CHARS = 2_000;
/** The most of one line a refusal quotes: a minified bundle is one line of a megabyte. */
const CHILD_FAILURE_LINE_MAX_CHARS = 400;

/**
 * What a child the node ran wrote to its error output, bounded for a refusal: each line to
 * `CHILD_FAILURE_LINE_MAX_CHARS`, the whole to `CHILD_FAILURE_MAX_CHARS`, from its start, and
 * `fallback` when it wrote nothing. It reads no format: the runner DevKit generates writes its own
 * refusal as one `error:` line (`reportFailures`), so the bound only keeps an uncaught crash of some
 * other program from quoting a megabyte line into the operator's terminal.
 */
export function childFailureText(stderr: string, fallback: string): string {
  const text = stderr
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== '')
    .map((line) =>
      line.length > CHILD_FAILURE_LINE_MAX_CHARS
        ? `${line.slice(0, CHILD_FAILURE_LINE_MAX_CHARS)}…`
        : line,
    )
    .join('\n')
    .trim();
  if (text === '') return fallback;
  return text.length > CHILD_FAILURE_MAX_CHARS
    ? `${text.slice(0, CHILD_FAILURE_MAX_CHARS)}…`
    : text;
}
