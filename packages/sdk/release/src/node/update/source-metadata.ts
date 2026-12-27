import { stat } from 'node:fs/promises';
import path from 'node:path';
import { createManagedFileBoundary } from 'stitchkit/files';
import { isMissing } from '../../../../src/fs-presence.ts';
import { verifyReleaseOriginChannelStatement } from '../../../../src/release-origin-channel-identity.ts';
import type {
  ReleaseOriginChannelStatement,
  ReleaseOriginManifest,
} from '../../../../src/release-origin-contract.ts';
import { verifyReleaseOriginManifestIdentity } from '../../../../src/release-origin-record.ts';
import { NodeUpdateRefusal } from './refusal.ts';

export const NODE_UPDATE_METADATA_MAX_BYTES = 262_144;

export function nodeUpdateSourceMetadata(input: {
  channelBytes: Uint8Array;
  manifestBytes: Uint8Array;
  publicKeyPem: string;
}) {
  const decode = (bytes: Uint8Array): unknown =>
    JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  const channel = verifyReleaseOriginChannelStatement({
    raw: decode(input.channelBytes),
    publicKeyPem: input.publicKeyPem,
  });
  if (!channel)
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-signature',
    });
  const manifest = verifyReleaseOriginManifestIdentity({
    raw: decode(input.manifestBytes),
    publicKeyPem: input.publicKeyPem,
    requestedVersion: channel.version,
  });
  if ('status' in manifest)
    throw new NodeUpdateRefusal('source-verification', { qualifier: manifest.status });
  if (manifest.releaseDigest !== channel.releaseDigest)
    throw new NodeUpdateRefusal('source-identity-changed');
  return { channel, manifest };
}

export function nodeUpdateSourceSelection(
  channel: ReleaseOriginChannelStatement,
  manifest: ReleaseOriginManifest,
) {
  if (channel.revision > 10_000) throw new NodeUpdateRefusal('source-chain-limit');
  const objectPath = (digest: string) => `objects/sha256/${digest.slice(0, 2)}/${digest}`;
  const objects = [
    manifest.suiteManifest,
    ...manifest.suiteAssets,
    manifest.sourceArchive,
  ];
  const revisions = Array.from(
    { length: channel.revision },
    (_, index) => `channels/stable/revisions/${String(index + 1).padStart(12, '0')}.json`,
  );
  return {
    objects: objects.map((object) => ({ ...object, file: objectPath(object.sha256) })),
    metadata: [
      `releases/${channel.version}.json`,
      `revocations/${channel.version}.json`,
      ...revisions,
    ],
  };
}

export async function readNodeUpdateSourceMetadata(
  root: string,
  relative: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  signal?.throwIfAborted();
  const boundary = await createManagedFileBoundary({
    root,
    maxReadBytes: NODE_UPDATE_METADATA_MAX_BYTES,
  });
  const file = await boundary.read(relative, {
    rejectSymlinks: true,
    stable: true,
    ...(signal ? { signal } : {}),
  });
  return file.bytes;
}

export async function selectedNodeUpdateBytes(
  root: string,
  files: string[],
  signal?: AbortSignal,
): Promise<number> {
  let bytes = 0;
  for (const file of files) {
    signal?.throwIfAborted();
    const entry = await stat(path.join(root, file)).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (entry) bytes += entry.size;
  }
  return bytes;
}
