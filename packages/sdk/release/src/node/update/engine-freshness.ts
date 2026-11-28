import path from 'node:path';
import { z } from 'zod';
import {
  compareSemanticVersions,
  readConsumerOriginProfile,
  readReleaseOrigin,
  Sha256HexSchema,
  UtcInstantSchema,
} from '../../../../src/index.ts';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import { ReleaseVersionSchema } from '../../../../src/release-version.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readInstalledAppsVersion } from '../commands/export-inventory.ts';

export const NodeEngineFreshnessSchema = z.strictObject({
  schema: z.literal('node-engine-freshness/v1'),
  status: z.enum(['current', 'behind', 'ahead', 'unbound', 'unavailable']),
  installedVersion: ReleaseVersionSchema.nullable(),
  authorityVersion: ReleaseVersionSchema.nullable(),
  authorityRevision: z.number().int().positive().nullable(),
  authorityReleaseDigest: Sha256HexSchema.nullable(),
  checkedAt: UtcInstantSchema,
  detail: z.string().min(1),
});
export type NodeEngineFreshness = z.infer<typeof NodeEngineFreshnessSchema>;

/** Compare installed bytes with the signed authority without applying the answer. */
export async function readNodeEngineFreshness(
  input: {
    platform?: NodeJS.Platform;
    homeDirectory?: string;
    targetRoot?: string;
    libraryRoot?: string;
    now?: Date;
    signal?: AbortSignal;
  } = {},
): Promise<NodeEngineFreshness> {
  input.signal?.throwIfAborted();
  /*
   * One root for both halves. The installed bytes were read from the staged node an
   * environment names while the authority came from the machine's own `/etc`, so a staged
   * node reported the freshness of the machine it sat on.
   */
  const where = {
    ...(input.platform ? { platform: input.platform } : {}),
    ...(input.homeDirectory ? { homeDirectory: input.homeDirectory } : {}),
    targetRoot: nodeTargetRoot(input),
  };
  const checkedAt = (input.now ?? new Date()).toISOString();
  const installedVersion = await readInstalledAppsVersion(
    input.libraryRoot ?? hostAppsPlatformPaths(where).libraryRoot,
  );
  const profile = await readConsumerOriginProfile(where);
  if (profile.status === 'missing') {
    return NodeEngineFreshnessSchema.parse({
      schema: 'node-engine-freshness/v1',
      status: 'unbound',
      installedVersion,
      authorityVersion: null,
      authorityRevision: null,
      authorityReleaseDigest: null,
      checkedAt,
      detail: 'this node has no bound signed authority',
    });
  }
  if (profile.status !== 'installed') {
    return NodeEngineFreshnessSchema.parse({
      schema: 'node-engine-freshness/v1',
      status: 'unavailable',
      installedVersion,
      authorityVersion: null,
      authorityRevision: null,
      authorityReleaseDigest: null,
      checkedAt,
      detail: `the bound authority profile is ${profile.status}`,
    });
  }
  // tolerates: a head that cannot be read; the freshness is reported "unavailable", which is exactly that.
  const head = await readReleaseOrigin({
    originRoot: path.resolve(profile.profile.originRoot),
    publicKeyPem: profile.publicKeyPem,
    now: input.now,
    ...(input.signal ? { signal: input.signal } : {}),
  }).catch((error: unknown) => {
    if (input.signal?.aborted) throw error;
    return null;
  });
  if (head?.status !== 'ok' || head.channel === null) {
    return NodeEngineFreshnessSchema.parse({
      schema: 'node-engine-freshness/v1',
      status: 'unavailable',
      installedVersion,
      authorityVersion: null,
      authorityRevision: null,
      authorityReleaseDigest: null,
      checkedAt,
      detail: `the signed authority answers ${head?.status ?? 'nothing'}`,
    });
  }
  const authorityVersion = head.manifest.version;
  const order =
    installedVersion === null
      ? -1
      : compareSemanticVersions(installedVersion, authorityVersion);
  const status = order === 0 ? 'current' : order < 0 ? 'behind' : 'ahead';
  return NodeEngineFreshnessSchema.parse({
    schema: 'node-engine-freshness/v1',
    status,
    installedVersion,
    authorityVersion,
    authorityRevision: head.channel.revision,
    authorityReleaseDigest: head.manifest.releaseDigest,
    checkedAt,
    detail:
      installedVersion === null
        ? `no engine is installed; authority offers ${authorityVersion}`
        : `${installedVersion} is ${status} relative to authority ${authorityVersion}`,
  });
}
