import { z } from 'zod';
import { readCompatibleDomainVersion } from './read-only-domain-version.ts';

export const CompatibleNodeDevStandsReadResultSchema = z.looseObject({
  schema: z.literal('node-dev-stands-read/v1'),
});

const CompatibleNodeDevStandsReadBaseSchema = z.looseObject({
  schema: z.string().min(1).max(200),
});
export type CompatibleNodeDevStandsReadResult = z.infer<
  typeof CompatibleNodeDevStandsReadBaseSchema
>;

type CompatibleNodeDevStandsDomainRead =
  | { status: 'ok' }
  | { status: 'invalid'; issue?: z.core.$ZodIssue }
  | {
      status: 'unsupported-domain-version';
      schema: string;
      result: CompatibleNodeDevStandsReadResult;
    };

/**
 * The domain check a dev-stands read gets before the envelope is matched.
 *
 * Its fields are read loosely, like every result of the compatible reader, and only the schema
 * tag is judged: the known version passes on to the envelope, a later one is reported with the
 * result as it came, and any other tag is a broken answer at `result.schema`.
 */
export function readCompatibleNodeDevStandsDomain(
  result: unknown,
): CompatibleNodeDevStandsDomainRead {
  const read = CompatibleNodeDevStandsReadBaseSchema.safeParse(result);
  if (!read.success) {
    const sourceIssue = read.error.issues[0];
    return {
      status: 'invalid',
      ...(sourceIssue
        ? { issue: { ...sourceIssue, path: ['result', ...sourceIssue.path] } }
        : {}),
    };
  }
  const version = readCompatibleDomainVersion(read.data.schema, {
    domain: 'node-dev-stands-read',
    current: 1,
    path: ['result'],
  });
  if (version.status === 'invalid') return version;
  if (version.status === 'later') {
    return {
      status: 'unsupported-domain-version',
      schema: read.data.schema,
      result: read.data,
    };
  }
  return { status: 'ok' };
}
