import { z } from 'zod';

export type CompatibleDomainVersionRead =
  | { status: 'current' }
  | { status: 'later' }
  | { status: 'invalid'; issue: z.core.$ZodIssue };

const LaterVersionSchema = z.string().regex(/^[1-9][0-9]*$/);

/**
 * Where a domain's schema tag stands against the version this reader knows.
 *
 * Only `<domain>/v<N>` with a canonical N above the known one is a later version, the answer a
 * reader is told to update for. Anything else — another domain's tag, an earlier version, a
 * leading zero, a space around the tag — is a broken answer, and saying «update DevKit» to it
 * would send the operator after a release that does not exist. Such a tag is reported as the
 * known literal reports it, at `path`.
 */
export function readCompatibleDomainVersion(
  schema: string,
  input: { domain: string; current: number; path: readonly PropertyKey[] },
): CompatibleDomainVersionRead {
  const known = `${input.domain}/v${input.current}`;
  if (schema === known) return { status: 'current' };
  const prefix = `${input.domain}/v`;
  const version = schema.startsWith(prefix)
    ? LaterVersionSchema.safeParse(schema.slice(prefix.length))
    : null;
  if (version?.success && BigInt(version.data) > BigInt(input.current))
    return { status: 'later' };
  return {
    status: 'invalid',
    issue: {
      code: 'invalid_value',
      values: [known],
      input: schema,
      path: [...input.path, 'schema'],
      message: `Invalid input: expected ${JSON.stringify(known)}`,
    },
  };
}
