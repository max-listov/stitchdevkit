import { verifyReleaseOriginChannelStatement } from '../../../../src/release-origin-channel-identity.ts';
import { readReleaseOrigin } from '../../../../src/release-origin-read.ts';
import { replicateReleaseOrigin } from '../../../../src/release-origin-replica.ts';
import type { NodeUpdateSource } from './contract.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import {
  nodeUpdateSourceMetadata,
  nodeUpdateSourceSelection,
  readNodeUpdateSourceMetadata,
  selectedNodeUpdateBytes,
} from './source-metadata.ts';

export async function copyLocalNodeUpdateSource(input: {
  source: Extract<NodeUpdateSource, { kind: 'local' }>;
  destination: string;
  publicKeyPem: string;
  signal: AbortSignal;
  now?: Date;
}) {
  const channelBytes = await readNodeUpdateSourceMetadata(
    input.source.root,
    'channels/stable.json',
    input.signal,
  );
  const channel = verifyReleaseOriginChannelStatement({
    raw: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(channelBytes)),
    publicKeyPem: input.publicKeyPem,
  });
  if (!channel)
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-signature',
    });
  const manifestBytes = await readNodeUpdateSourceMetadata(
    input.source.root,
    `releases/${channel.version}.json`,
    input.signal,
  );
  const frozen = nodeUpdateSourceMetadata({
    channelBytes,
    manifestBytes,
    publicKeyPem: input.publicKeyPem,
  });
  const selection = nodeUpdateSourceSelection(frozen.channel, frozen.manifest);
  const selectedFiles = [
    'channels/stable.json',
    ...selection.metadata,
    ...selection.objects.map((object) => object.file),
  ];
  const maxBytes = input.source.maxBytes ?? 512 * 1024 ** 2;
  const declaredBytes =
    selection.objects.reduce((sum, object) => sum + object.bytes, 0) +
    channelBytes.byteLength +
    manifestBytes.byteLength;
  if (
    declaredBytes > maxBytes ||
    (await selectedNodeUpdateBytes(input.source.root, selectedFiles, input.signal)) >
      maxBytes
  )
    throw new NodeUpdateRefusal('transfer-budget-exceeded');
  input.signal.throwIfAborted();
  const copied = await replicateReleaseOrigin({
    sourceRoot: input.source.root,
    targetRoot: input.destination,
    publicKeyPem: input.publicKeyPem,
    source: input.source.root,
    maxBytes,
    expectedStatementDigest: channel.statementDigest,
    signal: input.signal,
    ...(input.now ? { now: input.now } : {}),
  });
  input.signal.throwIfAborted();
  if (copied.status !== 'replicated' && copied.status !== 'already-current')
    throw new NodeUpdateRefusal('source-verification', { qualifier: copied.status });
  const head = await readReleaseOrigin({
    signal: input.signal,
    originRoot: input.destination,
    publicKeyPem: input.publicKeyPem,
    ...(input.now ? { now: input.now } : {}),
  });
  input.signal.throwIfAborted();
  if (head.status !== 'ok' || head.channel === null)
    throw new NodeUpdateRefusal('source-verification', { qualifier: head.status });
  if (head.channel.statementDigest !== channel.statementDigest)
    throw new NodeUpdateRefusal('source-identity-changed');
  const bytes = await selectedNodeUpdateBytes(
    input.destination,
    selectedFiles,
    input.signal,
  );
  if (bytes > maxBytes) throw new NodeUpdateRefusal('transfer-budget-exceeded');
  return { head, bytes };
}
