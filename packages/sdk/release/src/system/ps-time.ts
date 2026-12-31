/**
 * A time as `ps` prints it (`time`, `etime`), in milliseconds: `MM:SS.cc`, `HH:MM:SS.cc` or `DD-HH:MM:SS.cc` on
 * macOS, `HH:MM:SS` or `DD-HH:MM:SS` on Linux; `null` on malformed input.
 */
export function parseCpuTimeMs(text: string): number | null {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+(?:\.\d+)?)$/u.exec(text.trim());
  if (!match) return null;
  const days = Number(match[1] ?? '0');
  const hours = Number(match[2] ?? '0');
  const minutes = Number(match[3] ?? '0');
  const seconds = Number(match[4] ?? '0');
  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1_000;
}
