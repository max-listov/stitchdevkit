import { z } from 'zod';

/** Per failing command, shared by stdout and stderr; the stage has a separate reserve. */
export const MAX_COMMAND_DIAGNOSTIC_BYTES = 8_192;

export const CommandDiagnosticSchema = z.strictObject({
  stdout: z.string(),
  stderr: z.string(),
  sourceBytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
});
export type CommandDiagnostic = z.infer<typeof CommandDiagnosticSchema>;

export function emptyCommandDiagnostic(): CommandDiagnostic {
  return { stdout: '', stderr: '', sourceBytes: 0, truncated: false };
}

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER = new TextDecoder();

/** Redacted complete lines enter here; each stream retains its own bounded suffix. */
export function rememberCommandDiagnostic(
  diagnostic: CommandDiagnostic,
  stream: 'stdout' | 'stderr',
  text: string,
): void {
  diagnostic.sourceBytes += UTF8_ENCODER.encode(text).byteLength;
  const bytes = UTF8_ENCODER.encode(diagnostic[stream] + text);
  const limit = MAX_COMMAND_DIAGNOSTIC_BYTES / 2;
  if (bytes.byteLength > limit) diagnostic.truncated = true;
  let start = Math.max(0, bytes.byteLength - limit);
  while (
    start < bytes.byteLength &&
    (bytes[start] ?? 0) >= 0x80 &&
    (bytes[start] ?? 0) < 0xc0
  )
    start++;
  diagnostic[stream] = UTF8_DECODER.decode(bytes.subarray(start));
}
