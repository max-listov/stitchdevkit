import path from 'node:path';
import { createManagedFileBoundary } from 'stitchkit/files';
import { z } from 'zod';
import { readConsumerOriginProfile } from '../../../../src/consumer-update/origin-profile.ts';
import { nodeTargetRoot } from '../../../../src/node-target-root.ts';
import { readReleaseOrigin } from '../../../../src/release-origin-read.ts';
import { ReleaseVersionSchema } from '../../../../src/release-version.ts';
import { compareSemanticVersions } from '../../../../src/semantic-version.ts';
import { Sha256HexSchema, UtcInstantSchema } from '../../../../src/wire-primitives.ts';
import { hostAppsPlatformPaths } from '../../host-apps/paths.ts';
import { readHostAppsProfile } from '../../host-apps/profile.ts';
import {
  anchoredRegularFileFingerprint,
  BoundedStatFingerprintCache,
} from '../../host-apps/stat-fingerprint-cache.ts';
import { readInstalledAppsVersion } from '../commands/export-inventory.ts';
import { type NodeUpdateResult, NodeUpdateResultSchema } from './contract.ts';

const githubUpdateReceiptCache = new BoundedStatFingerprintCache<NodeUpdateResult>(32);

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

async function readGithubReleasesFreshness(input: {
  installedVersion: string | null;
  repository: string;
  stateRoot: string;
  checkedAt: string;
  signal?: AbortSignal;
}): Promise<NodeEngineFreshness> {
  const receiptKey = path.join(path.resolve(input.stateRoot), 'node-update.json');
  const receiptFingerprint = await anchoredRegularFileFingerprint(
    input.stateRoot,
    'node-update.json',
    { maxBytes: 262_144, singleLink: true },
  );
  const cachedReceipt = githubUpdateReceiptCache.get(receiptKey, receiptFingerprint);
  let receipt: NodeUpdateResult | null;
  if (cachedReceipt.hit) {
    receipt = cachedReceipt.value;
  } else {
    // tolerates: no update check has run yet or the receipt is unreadable; freshness stays unavailable without network I/O.
    receipt = await createManagedFileBoundary({
      root: input.stateRoot,
      maxReadBytes: 262_144,
    })
      .then((boundary) =>
        boundary.read('node-update.json', {
          rejectSymlinks: true,
          singleLink: true,
          stable: true,
          ...(input.signal ? { signal: input.signal } : {}),
        }),
      )
      .then((file) =>
        NodeUpdateResultSchema.parse(
          JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)),
        ),
      )
      .catch((error: unknown) => {
        if (input.signal?.aborted) throw error;
        return null;
      });
    if (receipt !== null && receiptFingerprint !== null) {
      const afterFingerprint = await anchoredRegularFileFingerprint(
        input.stateRoot,
        'node-update.json',
        { maxBytes: 262_144, singleLink: true },
      );
      if (afterFingerprint === receiptFingerprint) {
        githubUpdateReceiptCache.set(receiptKey, receiptFingerprint, receipt);
      }
    }
  }
  const authority = receipt?.available ?? receipt?.target ?? null;
  if (
    !authority ||
    !receipt ||
    !['current', 'updated', 'available', 'origin-behind'].includes(receipt.status)
  ) {
    return NodeEngineFreshnessSchema.parse({
      schema: 'node-engine-freshness/v1',
      status: 'unavailable',
      installedVersion: input.installedVersion,
      authorityVersion: null,
      authorityRevision: null,
      authorityReleaseDigest: null,
      checkedAt: input.checkedAt,
      detail: `configured for signed GitHub Releases (${input.repository}); run devkit update --check to query the latest signed release`,
    });
  }
  const order =
    input.installedVersion === null
      ? -1
      : compareSemanticVersions(input.installedVersion, authority.version);
  const status = order === 0 ? 'current' : order < 0 ? 'behind' : 'ahead';
  return NodeEngineFreshnessSchema.parse({
    schema: 'node-engine-freshness/v1',
    status,
    installedVersion: input.installedVersion,
    authorityVersion: authority.version,
    authorityRevision: authority.revision,
    authorityReleaseDigest: authority.releaseDigest,
    checkedAt: receipt.checkedAt,
    detail:
      input.installedVersion === null
        ? `no engine is installed; last verified signed GitHub release (${input.repository}) offers ${authority.version}`
        : `${input.installedVersion} is ${status} relative to last verified signed GitHub release ${authority.version} (${input.repository})`,
  });
}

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
  const paths = hostAppsPlatformPaths(where);
  const installedVersion = await readInstalledAppsVersion(
    input.libraryRoot ?? paths.libraryRoot,
  );
  // tolerates: a node without an apps profile falls back to origin-profile resolution.
  const appsProfile = await readHostAppsProfile({ profileFile: paths.profileFile }).catch(
    (error: unknown) => {
      if (input.signal?.aborted) throw error;
      return null;
    },
  );
  if (appsProfile?.surfaceUpdateSource?.kind === 'github-releases') {
    return readGithubReleasesFreshness({
      installedVersion,
      repository: appsProfile.surfaceUpdateSource.repository,
      stateRoot: paths.stateRoot,
      checkedAt,
      ...(input.signal ? { signal: input.signal } : {}),
    });
  }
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
