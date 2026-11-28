import { z } from 'zod';
import { ReleaseProbeFailure } from '../release/probe-failure.ts';

/** HTTP field names are tokens; values cannot contain control or non-byte characters. */
export const RequestHeadersSchema = z
  .record(
    z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u, 'Invalid HTTP header name'),
    z
      .string()
      .regex(/^[\t\x20-\x7e\x80-\xff]*$/u, 'Invalid HTTP header value')
      .transform((value) => value.replace(/^[\t ]+|[\t ]+$/gu, '')),
  )
  .superRefine((headers, context) => {
    const names = new Set<string>();
    for (const name of Object.keys(headers)) {
      const normalized = name.toLowerCase();
      if (names.has(normalized)) {
        context.addIssue({ code: 'custom', message: 'Duplicate HTTP header name' });
      }
      names.add(normalized);
    }
  });

/** The transport owns authentication; supplied headers cannot shadow its bearer token. */
export const McpRequestHeadersSchema = RequestHeadersSchema.refine(
  (headers) =>
    !Object.keys(headers).some((name) => name.toLowerCase() === 'authorization'),
  'MCP Authorization is owned by tokenEnv/token, not requestHeaders',
);

/** Header values are confidential even when a remote endpoint reflects them in an error. */
export function redactRequestFailure(error: unknown, values: string[]): Error {
  const secrets = values
    .filter((value) => value.length > 0)
    .sort((a, b) => b.length - a.length);
  if (secrets.length === 0 && error instanceof Error) return error;
  const redact = (text: string) => {
    let result = text;
    for (const secret of secrets) result = result.replaceAll(secret, '[redacted]');
    return result;
  };
  const message = redact(error instanceof Error ? error.message : String(error));
  // A cause is evidence, too: retain its diagnostic text without exposing arbitrary SDK fields.
  const cause =
    error instanceof Error && error.cause !== undefined
      ? { cause: new Error(redact(String(error.cause))) }
      : {};
  if (error instanceof ReleaseProbeFailure) {
    return new ReleaseProbeFailure(error.kind, message, {
      ...cause,
      ...(error.responseStatus === null ? {} : { responseStatus: error.responseStatus }),
      ...(error.retryAfterMs === null ? {} : { retryAfterMs: error.retryAfterMs }),
    });
  }
  return new Error(message, cause);
}
