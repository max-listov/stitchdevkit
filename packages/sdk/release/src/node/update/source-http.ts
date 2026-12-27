import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { mapConcurrently } from 'stitchkit/primitives';
import { verifyReleaseOriginChannelStatement } from '../../../../src/release-origin-channel-identity.ts';
import type { ReleaseOriginReadOutcome } from '../../../../src/release-origin-contract.ts';
import { readReleaseOrigin } from '../../../../src/release-origin-read.ts';
import type { NodeUpdateSource } from './contract.ts';
import { NodeUpdateRefusal } from './refusal.ts';
import {
  NODE_UPDATE_METADATA_MAX_BYTES,
  nodeUpdateSourceMetadata,
  nodeUpdateSourceSelection,
} from './source-metadata.ts';

type VerifiedHead = Extract<ReleaseOriginReadOutcome, { status: 'ok' }>;

/* Small signed files are fetched side by side; the chain of a long-lived channel has hundreds. */
const PARALLEL_FETCHES = 16;

/**
 * The signed store served as static files over HTTP: the node pulls it itself, so the publisher
 * needs no way into the node and one place serves every node.
 *
 * Trust is the node's own key, exactly as for a local or SSH source: the channel and the manifest
 * are verified as soon as they arrive, only the objects that manifest names are fetched, and the
 * frozen copy is read back through the same verified reader before anything is installed. The
 * transport adds nothing to trust, so it may be plain HTTP only to a loopback mirror; anywhere
 * else it is HTTPS.
 */
async function fetchBounded(input: {
  url: URL;
  maxBytes: number;
  optional?: boolean;
  signal: AbortSignal;
}): Promise<Uint8Array | null> {
  let response: Response;
  try {
    response = await fetch(input.url, { signal: input.signal, redirect: 'error' });
  } catch (error) {
    if (input.signal.aborted) throw error;
    throw new NodeUpdateRefusal('source-read-failed', { cause: error });
  }
  if (response.status === 404 && input.optional) {
    await response.body?.cancel();
    return null;
  }
  if (response.status === 404) {
    await response.body?.cancel();
    throw new NodeUpdateRefusal('source-missing', {
      cause: new Error(`${input.url.href} answered 404`),
    });
  }
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new NodeUpdateRefusal('source-read-failed', {
      cause: new Error(`${input.url.href} answered ${response.status}`),
    });
  }
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (declared > input.maxBytes) {
    await response.body.cancel();
    throw new NodeUpdateRefusal('transfer-budget-exceeded');
  }
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    input.signal.throwIfAborted();
    bytes += chunk.byteLength;
    if (bytes > input.maxBytes) {
      await response.body.cancel();
      throw new NodeUpdateRefusal('transfer-budget-exceeded');
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export function nodeUpdateHttpBase(url: string): URL {
  const base = new URL(url.endsWith('/') ? url : `${url}/`);
  const loopback = ['127.0.0.1', '[::1]', 'localhost'].includes(base.hostname);
  if (base.protocol !== 'https:' && !(base.protocol === 'http:' && loopback))
    throw new Error(
      `node-update-source-insecure: ${base.href} is not HTTPS; plain HTTP is accepted only from a loopback mirror`,
    );
  if (base.username || base.password || base.search || base.hash)
    throw new Error(
      `node-update-source-url-refused: ${base.href} carries credentials, a query or a fragment`,
    );
  return base;
}

export async function copyHttpNodeUpdateSource(input: {
  source: Extract<NodeUpdateSource, { kind: 'http' }>;
  destination: string;
  publicKeyPem: string;
  signal: AbortSignal;
  now?: Date;
}): Promise<{ head: VerifiedHead; bytes: number }> {
  const base = nodeUpdateHttpBase(input.source.url);
  const maxBytes = input.source.maxBytes ?? 512 * 1024 ** 2;
  let transferred = 0;
  const get = async (relative: string, limit: number, optional = false) => {
    const bytes = await fetchBounded({
      url: new URL(relative, base),
      maxBytes: limit,
      optional,
      signal: input.signal,
    });
    transferred += bytes?.byteLength ?? 0;
    if (transferred > maxBytes) throw new NodeUpdateRefusal('transfer-budget-exceeded');
    return bytes;
  };
  const required = async (relative: string, limit: number) => {
    const bytes = await get(relative, limit);
    if (!bytes) throw new NodeUpdateRefusal('source-missing');
    return bytes;
  };
  const channelBytes = await required(
    'channels/stable.json',
    NODE_UPDATE_METADATA_MAX_BYTES,
  );
  /* The manifest is named by a channel whose signature is checked before it is asked for. */
  const announced = verifyReleaseOriginChannelStatement({
    raw: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(channelBytes)),
    publicKeyPem: input.publicKeyPem,
  });
  if (!announced)
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-signature',
    });
  const manifestFile = `releases/${announced.version}.json`;
  const manifestBytes = await required(manifestFile, NODE_UPDATE_METADATA_MAX_BYTES);
  const { channel, manifest } = nodeUpdateSourceMetadata({
    channelBytes,
    manifestBytes,
    publicKeyPem: input.publicKeyPem,
  });
  const selection = nodeUpdateSourceSelection(channel, manifest);
  if (selection.objects.reduce((sum, object) => sum + object.bytes, 0) > maxBytes)
    throw new NodeUpdateRefusal('transfer-budget-exceeded');
  const write = async (relative: string, bytes: Uint8Array) => {
    input.signal.throwIfAborted();
    const file = path.join(input.destination, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, bytes);
  };
  const work: Array<() => Promise<void>> = [
    ...selection.metadata
      .filter((file) => file !== manifestFile)
      .map((file) => async () => {
        /* A revocation exists only for a revoked version; its absence is the ordinary answer. */
        const bytes = await get(
          file,
          NODE_UPDATE_METADATA_MAX_BYTES,
          file.startsWith('revocations/'),
        );
        if (bytes) await write(file, bytes);
      }),
    ...selection.objects.map((object) => async () => {
      await write(object.file, await required(object.file, object.bytes));
    }),
  ];
  await mapConcurrently(work, {
    limit: PARALLEL_FETCHES,
    signal: input.signal,
    run: (fetchAndWrite) => fetchAndWrite(),
  });
  await write('channels/stable.json', channelBytes);
  await write(manifestFile, manifestBytes);
  const head = await readReleaseOrigin({
    signal: input.signal,
    originRoot: input.destination,
    publicKeyPem: input.publicKeyPem,
    ...(input.now ? { now: input.now } : {}),
  });
  if (head.status !== 'ok')
    throw new NodeUpdateRefusal('source-verification', { qualifier: head.status });
  if (
    head.channel?.statementDigest !== channel.statementDigest ||
    head.manifest.releaseDigest !== manifest.releaseDigest
  )
    throw new NodeUpdateRefusal('source-identity-changed');
  return { head, bytes: transferred };
}
