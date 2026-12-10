import { z } from 'zod';

/** HTTP field names are RFC 7230 tokens; values are single-byte header field content (Latin-1 / HTAB) with outer whitespace trimmed. */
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
