/** A line that states an error: Bun's `error:` line, a named `…Error:` and an explicit cause. */
const ERROR_LINE = /^\s*(?:error:|[A-Za-z]*Error\b:?|cause:|caused by\b)/i;
const KEPT_ERROR_LINES_MAX_BYTES = 2048;

/**
 * The error lines of the part a bounded diagnostic leaves out. A nested failure (a native
 * qualifier's own refusal, the members of an `AggregateError`) is printed between the first
 * assertion and the last frame, so the head and the tail alone dropped exactly the cause.
 */
function errorLinesOf(middle: string): string {
  const kept: string[] = [];
  let bytes = 0;
  for (const line of middle.split('\n')) {
    if (!ERROR_LINE.test(line)) continue;
    const size = Buffer.byteLength(line) + 1;
    if (bytes + size > KEPT_ERROR_LINES_MAX_BYTES) {
      kept.push('[more error lines truncated]');
      break;
    }
    kept.push(line);
    bytes += size;
  }
  return kept.join('\n');
}

/** Failed assertions must remain in the retained tail after verbose test output. */
export function failedTestDiagnostics(junit: string): string {
  const quote = String.fromCharCode(34);
  const failures: string[] = [];
  for (const testcase of junit.split('<testcase').slice(1)) {
    const body = testcase.split('</testcase>')[0] ?? '';
    const failure = body.match(/<(failure|error)\b[^>]*>([\s\S]*?)<\/\1>/);
    if (!failure) continue;
    const name = body.split(`name=${quote}`)[1]?.split(quote)[0] ?? 'unnamed test';
    const file = body.split(`file=${quote}`)[1]?.split(quote)[0] ?? 'unknown file';
    failures.push(`${file}: ${name}\n${failure[2] ?? ''}`);
  }
  if (failures.length === 0) return '';
  const decode = (text: string) =>
    text
      .replaceAll('&#10;', '\n')
      .replaceAll('&quot;', quote)
      .replaceAll('&apos;', String.fromCharCode(39))
      .replaceAll('&lt;', '<')
      .replaceAll('&gt;', '>')
      .replaceAll('&amp;', '&');
  // 64 × 4 KiB (2 KiB of head and tail, at most 2 KiB of error lines) fits inside the 1 MiB log tail.
  const displayed = failures.slice(0, 64).map((failure) => {
    const decoded = decode(failure);
    if (Buffer.byteLength(decoded) <= 2048) return decoded;
    const bytes = Buffer.from(decoded);
    const continuation = (byte: number | undefined) =>
      byte !== undefined && (byte & 0xc0) === 0x80;
    let headEnd = 1024;
    let tailStart = bytes.length - 1024;
    while (continuation(bytes[headEnd])) headEnd -= 1;
    while (continuation(bytes[tailStart])) tailStart += 1;
    const errors = errorLinesOf(bytes.toString('utf8', headEnd, tailStart));
    const marker = errors
      ? `\n[truncated; its error lines:]\n${errors}\n[end of truncated error lines]\n`
      : '\n[truncated]\n';
    return `${bytes.toString('utf8', 0, headEnd)}${marker}${bytes.toString('utf8', tailStart)}`;
  });
  return `JUnit failures: ${failures.length}; displayed: ${displayed.length}\n${displayed.join('\n\n')}`;
}
