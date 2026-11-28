import { parseJsonOrNull } from 'stitchdevkit';
import { z } from 'zod';
import { ReleaseVersionSchema } from '../packages/sdk/src/release-version.ts';
import { shellQuote } from '../packages/sdk/src/shell-quote.ts';
import {
  type FleetNode,
  type Line,
  type ReadCommand,
  readOnNode,
} from './status-line.ts';

const ChannelSchema = z.object({
  channel: z.string().min(1),
  version: ReleaseVersionSchema,
  revision: z.number().int().nonnegative(),
});
type Channel = z.infer<typeof ChannelSchema>;
const OwnerSchema = z.object({
  originRoot: z.string().startsWith('/'),
  channel: z.string().regex(/^[\w-]+$/),
});
const ReplicasSchema = z.object({
  replicas: z.array(
    z.object({
      label: z.string().min(1),
      host: z.string().min(1).optional(),
      originRoot: z.string().startsWith('/'),
    }),
  ),
});

export function interpretChannel(
  subject: string,
  value: unknown,
  expected?: Channel | null,
): Line {
  const parsed = ChannelSchema.safeParse(value);
  if (!parsed.success)
    return { subject, state: 'unknown', detail: 'channel unreadable or invalid' };
  const current = parsed.data;
  const detail = `${current.channel} ${current.version}, revision ${current.revision}`;
  if (expected === null)
    return { subject, state: 'unknown', detail: `${detail}; origin unreadable` };
  if (
    expected !== undefined &&
    (current.channel !== expected.channel ||
      current.version !== expected.version ||
      current.revision !== expected.revision)
  ) {
    return {
      subject,
      state: 'bad',
      detail: `${detail}; expected ${expected.channel} ${expected.version}, revision ${expected.revision}`,
    };
  }
  return { subject, state: 'ok', detail };
}

/**
 * Read one origin snapshot and compare every declared replica against it.
 *
 * The nodes come back with the lines, because the declaration is read here and
 * every other question about the fleet is asked of the same list. A second
 * reader parsing `replicas.json` again would be a second answer to «which nodes
 * are there», and the publisher would be in one of them and not the other.
 */
export async function readChannels(
  run: ReadCommand,
): Promise<{ lines: Line[]; published: string | null; nodes: FleetNode[] }> {
  const [profile, declaration] = await Promise.all([
    run(['cat', '/etc/stitchdevkit/release-owner.json'], { privileged: true }),
    run(['cat', '/etc/stitchdevkit/replicas.json'], { privileged: true }),
  ]);
  const owner = OwnerSchema.safeParse(
    profile.code === 0 ? parseJsonOrNull(profile.out) : null,
  );
  const source = owner.success
    ? await run(['cat', `${owner.data.originRoot}/channels/${owner.data.channel}.json`], {
        privileged: true,
      })
    : null;
  const parsed = ChannelSchema.safeParse(
    source?.code === 0 ? parseJsonOrNull(source.out) : null,
  );
  const expected =
    parsed.success && owner.success && parsed.data.channel === owner.data.channel
      ? parsed.data
      : null;
  const lines = [interpretChannel('channel', expected)];
  const replicas = ReplicasSchema.safeParse(
    declaration.code === 0 ? parseJsonOrNull(declaration.out) : null,
  );
  if (!replicas.success)
    return {
      lines: [
        ...lines,
        {
          subject: 'nodes',
          state: 'unknown',
          detail: 'replica declaration unreadable or invalid',
        },
      ],
      published: expected?.version ?? null,
      nodes: [],
    };
  const channel = owner.success ? owner.data.channel : null;
  const nodeLines = await Promise.all(
    replicas.data.replicas.map(async (replica): Promise<Line> => {
      if (channel === null)
        return {
          subject: `node ${replica.label}`,
          state: 'unknown',
          detail: 'owner channel unreadable',
        };
      const file = `${replica.originRoot}/channels/${channel}.json`;
      const read = await readOnNode(run, replica, `cat ${shellQuote(file)}`);
      return interpretChannel(
        `node ${replica.label}`,
        read.code === 0 ? parseJsonOrNull(read.out) : null,
        expected,
      );
    }),
  );
  /*
   * The publisher is a node too, and it is the one with no hop. It is named
   * rather than derived from a host list, because every declared replica is
   * somewhere else by definition and the machine holding the origin would
   * otherwise be the only node nothing asked about.
   */
  return {
    lines: [...lines, ...nodeLines],
    published: expected?.version ?? null,
    nodes: [{ label: 'publisher' }, ...replicas.data.replicas],
  };
}
