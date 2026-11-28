import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { HostAppsProfileSchema, readHostAppsProfile } from '../../host-apps/profile.ts';
import { withNodeStateLock } from '../state-lock.ts';
import { type NodeUpdateSource, NodeUpdateSourceSchema } from './contract.ts';

export const NodeUpdateSourceResultSchema = z.strictObject({
  schema: z.literal('node-update-source/v1'),
  status: z.enum(['configured', 'declared', 'unconfigured']),
  source: NodeUpdateSourceSchema.nullable(),
});

export async function configureNodeUpdateSource(input: {
  source?: NodeUpdateSource;
  platform?: NodeJS.Platform;
  targetRoot?: string;
  homeDirectory?: string;
}) {
  const paths = hostAppsPlatformPaths(input);
  const read = () => readHostAppsProfile({ profileFile: paths.profileFile });
  if (!input.source) {
    const profile = await read();
    return NodeUpdateSourceResultSchema.parse({
      schema: 'node-update-source/v1',
      status: profile.surfaceUpdateSource ? 'declared' : 'unconfigured',
      source: profile.surfaceUpdateSource ?? null,
    });
  }
  const source = NodeUpdateSourceSchema.parse(input.source);
  return withNodeStateLock(
    { stateRoot: paths.stateRoot, name: 'node-update' },
    async () => {
      const profile = HostAppsProfileSchema.parse({
        ...(await read()),
        surfaceUpdateSource: source,
      });
      await writeFileAtomic(
        path.resolve(paths.profileFile),
        `${JSON.stringify(profile, null, 2)}\n`,
        { mode: 0o644 },
      );
      return NodeUpdateSourceResultSchema.parse({
        schema: 'node-update-source/v1',
        status: 'configured',
        source,
      });
    },
  );
}
