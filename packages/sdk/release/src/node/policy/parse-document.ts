import type { z } from 'zod';

/** What judging one policy document concluded. */
export interface PolicyVerdict {
  verdict: 'sound' | 'refused';
  said: string;
}

export function parsedJson(text: string): { json: unknown } | { notJson: string } {
  try {
    return { json: JSON.parse(text) };
  } catch (error) {
    return { notJson: error instanceof Error ? error.message : String(error) };
  }
}

export function parseNodePolicyDocument<T>(
  text: string,
  schema: z.ZodType<T>,
  code: string,
  schemaName: string,
  subject = '',
): { ok: true; data: T } | { ok: false; refused: PolicyVerdict } {
  const prefix = subject ? `${code}: ${subject} is ` : `${code}: `;
  const document = parsedJson(text);
  if ('notJson' in document) {
    return {
      ok: false,
      refused: { verdict: 'refused', said: `${prefix}not JSON: ${document.notJson}` },
    };
  }
  const parsed = schema.safeParse(document.json);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.map(String).join('.') || '(root)'} ${issue.message}`)
      .join('; ');
    return {
      ok: false,
      refused: {
        verdict: 'refused',
        said: `${prefix}not a ${schemaName} document: ${detail}`,
      },
    };
  }
  return { ok: true, data: parsed.data };
}
