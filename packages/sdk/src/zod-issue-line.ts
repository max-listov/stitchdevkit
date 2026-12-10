import type { z } from 'zod';

/** Zod issues as one operator line: `path: message`, joined by `; `. */
export function zodIssueLine(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const location = issue.path.length > 0 ? `${issue.path.join('.')}: ` : '';
      return `${location}${issue.message}`;
    })
    .join('; ');
}
