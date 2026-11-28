import { readBoundedRegularFile } from './bounded-file.ts';
import type {
  ReleaseOriginManifest,
  ReleaseOriginReadOutcome,
} from './release-origin-contract.ts';
import {
  readReleaseOriginRevocation,
  verifyReleaseOriginManifestIdentity,
} from './release-origin-record.ts';
import { copyImmutableOrThrow } from './release-origin-replica-files.ts';
import {
  originReleaseManifestPath,
  originRevocationPath,
} from './release-origin-storage.ts';

/** Capture selected revocation state without requiring a writable delivery source. */
export async function replicateOriginRevocation(input: {
  sourceRoot: string;
  targetRoot: string;
  version: string;
  manifest?: ReleaseOriginManifest;
  publicKeyPem: string;
  signal?: AbortSignal;
}): Promise<ReleaseOriginReadOutcome | null> {
  input.signal?.throwIfAborted();
  const manifest =
    input.manifest ??
    verifyReleaseOriginManifestIdentity({
      raw: JSON.parse(
        await readBoundedRegularFile(
          originReleaseManifestPath(input.sourceRoot, input.version),
        ),
      ),
      publicKeyPem: input.publicKeyPem,
      requestedVersion: input.version,
    });
  if ('status' in manifest) return manifest;
  const revocation = await readReleaseOriginRevocation({
    originRoot: input.sourceRoot,
    manifest,
    publicKeyPem: input.publicKeyPem,
  });
  if (!revocation) return null;
  if (revocation.status === 'revoked') {
    await copyImmutableOrThrow(
      originRevocationPath(input.sourceRoot, manifest.version),
      originRevocationPath(input.targetRoot, manifest.version),
      { signal: input.signal },
    );
    const copied = await readReleaseOriginRevocation({
      originRoot: input.targetRoot,
      manifest,
      publicKeyPem: input.publicKeyPem,
    });
    if (copied?.status !== 'revoked')
      throw new Error('Replicated origin revocation does not verify');
  }
  return revocation;
}
