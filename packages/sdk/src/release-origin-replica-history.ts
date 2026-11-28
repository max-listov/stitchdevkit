import path from 'node:path';
import { readBoundedRegularFile } from './bounded-file.ts';
import { isMissing, readdirOrEmpty } from './fs-presence.ts';
import { verifyReleaseOriginChannelStatement } from './release-origin-channel-identity.ts';
import type { ReleaseOriginChannelStatement } from './release-origin-contract.ts';
import { copyImmutableOrThrow } from './release-origin-replica-files.ts';
import {
  originChannelRevisionPath,
  originStableManifestPath,
} from './release-origin-storage.ts';

/** Signed published revision remains a floor when its release becomes unusable. */
export async function readOriginReplicationFloor(input: {
  originRoot: string;
  publicKeyPem: string;
  highestRevisionSeen: number;
}): Promise<number> {
  const raw = await readBoundedRegularFile(
    originStableManifestPath(input.originRoot),
  ).catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  if (raw === null) return input.highestRevisionSeen;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const statement = verifyReleaseOriginChannelStatement({
    raw: parsed,
    publicKeyPem: input.publicKeyPem,
  });
  return Math.max(input.highestRevisionSeen, statement?.revision ?? 0);
}

export async function replicateOriginChannelChain(input: {
  sourceRoot: string;
  targetRoot: string;
  channel: ReleaseOriginChannelStatement;
  publicKeyPem: string;
  signal?: AbortSignal;
}): Promise<void> {
  const revisionRoot = path.join(
    path.resolve(input.sourceRoot),
    'channels',
    input.channel.channel,
    'revisions',
  );
  const present = new Set(await readdirOrEmpty(revisionRoot));
  for (let revision = 1; revision <= input.channel.revision; revision += 1) {
    input.signal?.throwIfAborted();
    const name = `${revision.toString().padStart(12, '0')}.json`;
    if (!present.has(name))
      throw new Error(`Source channel chain is incomplete at revision ${revision}`);
    const raw = await readBoundedRegularFile(path.join(revisionRoot, name));
    if (
      verifyReleaseOriginChannelStatement({
        raw: JSON.parse(raw),
        publicKeyPem: input.publicKeyPem,
      }) === null
    )
      throw new Error(`Source channel statement ${revision} does not verify`);
    await copyImmutableOrThrow(
      path.join(revisionRoot, name),
      originChannelRevisionPath(
        input.targetRoot,
        input.channel.channel,
        revision,
        input.channel.statementDigest,
      ),
      { signal: input.signal },
    );
  }
}
