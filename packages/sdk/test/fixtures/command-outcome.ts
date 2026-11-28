import type { CommandOutcome } from '../../src/command.ts';

/** What a stubbed finite command reports, as the byte outcome the runner would have returned. */
export function textOutcome(text: {
  exitCode: number | null;
  stdout?: string;
  stderr?: string;
  signal?: string | null;
}): CommandOutcome {
  const encoder = new TextEncoder();
  return {
    exitCode: text.exitCode,
    signal: text.signal ?? null,
    descendantsStopped: false,
    stdout: encoder.encode(text.stdout ?? ''),
    stderr: encoder.encode(text.stderr ?? ''),
  };
}
