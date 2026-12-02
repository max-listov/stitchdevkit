import { parseJsonOrNull } from 'stitchdevkit';
import { z } from 'zod';
import { ReleaseVersionSchema } from '../packages/sdk/src/release-version.ts';
import type { FleetNode, Line, ReadCommand } from './status-line.ts';

const ChannelSchema = z.object({
  channel: z.string().min(1),
  version: ReleaseVersionSchema,
  revision: z.number().int().nonnegative(),
});
const OwnerSchema = z.object({
  originRoot: z.string().startsWith('/'),
  channel: z.string().regex(/^[\w-]+$/),
});

export function interpretChannel(subject: string, value: unknown): Line {
  const parsed = ChannelSchema.safeParse(value);
  if (!parsed.success)
    return { subject, state: 'unknown', detail: 'channel unreadable or invalid' };
  const current = parsed.data;
  return {
    subject,
    state: 'ok',
    detail: `${current.channel} ${current.version}, revision ${current.revision}`,
  };
}

/**
 * Read the publisher's origin channel snapshot and report this machine as the observed node.
 *
 * Remote nodes update independently from signed GitHub Releases (`devkit source --github-releases`),
 * so status observes the publisher's local origin, surface and catalog directly.
 */
export async function readChannels(
  run: ReadCommand,
): Promise<{ lines: Line[]; published: string | null; nodes: FleetNode[] }> {
  const profile = await run(['cat', '/etc/stitchdevkit/release-owner.json'], {
    privileged: true,
  });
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
  return {
    lines: [interpretChannel('channel', expected)],
    published: expected?.version ?? null,
    nodes: [{ label: 'publisher' }],
  };
}
