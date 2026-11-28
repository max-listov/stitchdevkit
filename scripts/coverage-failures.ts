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
  // 64 × 2 KiB fits comfortably inside the publisher's 1 MiB retained log tail.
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
    return `${bytes.toString('utf8', 0, headEnd)}\n[truncated]\n${bytes.toString('utf8', tailStart)}`;
  });
  return `JUnit failures: ${failures.length}; displayed: ${displayed.length}\n${displayed.join('\n\n')}`;
}
