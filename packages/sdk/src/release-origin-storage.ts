import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { FileDigestSizeMismatch, fileSha256 } from './file-sha256.ts';
import { isMissing } from './fs-presence.ts';
import type { ReleaseOriginObject } from './release-origin-contract.ts';

export function originObjectPath(originRoot: string, sha256: string): string {
  return path.join(
    path.resolve(originRoot),
    'objects',
    'sha256',
    sha256.slice(0, 2),
    sha256,
  );
}

export function originStagedManifestPath(
  originRoot: string,
  releaseDigest: string,
): string {
  return path.join(path.resolve(originRoot), 'staging', `${releaseDigest}.json`);
}

export function originReleaseManifestPath(originRoot: string, version: string): string {
  return path.join(path.resolve(originRoot), 'releases', `${version}.json`);
}

export function originStableManifestPath(originRoot: string): string {
  return path.join(path.resolve(originRoot), 'channels', 'stable.json');
}

export function originChannelRevisionPath(
  originRoot: string,
  channel: string,
  revision: number,
  _statementDigest: string,
): string {
  return path.join(
    path.resolve(originRoot),
    'channels',
    channel,
    'revisions',
    `${revision.toString().padStart(12, '0')}.json`,
  );
}

export function originChannelLockPath(originRoot: string, channel: string): string {
  return path.join(path.resolve(originRoot), 'locks', `${channel}.lock`);
}

export function originRevocationPath(originRoot: string, version: string): string {
  return path.join(path.resolve(originRoot), 'revocations', `${version}.json`);
}

export async function inspectOriginObject(
  originRoot: string,
  object: ReleaseOriginObject,
  options: { signal?: AbortSignal } = {},
): Promise<
  { path: string } & (
    | { status: 'ok' | 'missing' }
    | { status: 'size-mismatch'; observedBytes: number }
    | { status: 'corrupt'; observedSha256: string }
  )
> {
  const target = originObjectPath(originRoot, object.sha256);
  const metadata = await lstat(target).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (!metadata?.isFile() || metadata.isSymbolicLink()) {
    return { path: target, status: 'missing' };
  }
  if (metadata.size !== object.bytes)
    return { path: target, status: 'size-mismatch', observedBytes: metadata.size };
  try {
    const observedSha256 = await fileSha256(target, {
      ...options,
      expectedBytes: object.bytes,
    });
    return observedSha256 === object.sha256
      ? { path: target, status: 'ok' }
      : { path: target, status: 'corrupt', observedSha256 };
  } catch (cause) {
    if (cause instanceof FileDigestSizeMismatch)
      return {
        path: target,
        status: 'size-mismatch',
        observedBytes: cause.observedBytes,
      };
    throw cause;
  }
}
