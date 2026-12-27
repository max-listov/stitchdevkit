import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runFiniteCommand } from '../../../../src/command.ts';
import { verifyReleaseOriginChannelStatement } from '../../../../src/release-origin-channel-identity.ts';
import type { ReleaseOriginReadOutcome } from '../../../../src/release-origin-contract.ts';
import { readReleaseOrigin } from '../../../../src/release-origin-read.ts';
import { verifyReleaseOriginManifestIdentity } from '../../../../src/release-origin-record.ts';
import { parseSshFailure, type SshFailure } from '../../foreign-text/ssh.ts';
import { buildRemoteShellCommand } from '../../transports/remote-shell.ts';
import { targetRsh, targetSsh } from '../../transports/target-ssh.ts';
import { NODE_UPDATE_TRANSFER_TIMEOUT_MS, type NodeUpdateSource } from './contract.ts';
import { NodeUpdateRefusal, type NodeUpdateRefusalCode } from './refusal.ts';
import {
  NODE_UPDATE_METADATA_MAX_BYTES,
  nodeUpdateSourceSelection,
  selectedNodeUpdateBytes,
} from './source-metadata.ts';

const SSH_FAILURE_REFUSALS: Readonly<Record<SshFailure, NodeUpdateRefusalCode>> = {
  authentication: 'ssh-authentication',
  'host-key': 'ssh-host-key',
  unreachable: 'ssh-unreachable',
  'remote-path-missing': 'source-missing',
};

/**
 * The refusal for a failed ssh/rsync call; the tool's own text stays as the `cause`.
 *
 * A failure SSH does not explain names the tool that failed and how it exited (`rsync-exit-1`):
 * without it a node started with a narrow PATH, which ran a different rsync than the operator's
 * shell does, reported a transfer failure that read as a network fault.
 */
function sshSourceFailure(input: {
  stderr: Uint8Array;
  operation: 'read' | 'transfer';
  tool: string;
  exitCode: number | null;
}): NodeUpdateRefusal {
  const text = new TextDecoder().decode(input.stderr);
  const failure = parseSshFailure(text);
  if (failure !== null)
    return new NodeUpdateRefusal(SSH_FAILURE_REFUSALS[failure], {
      cause: new Error(text),
    });
  return new NodeUpdateRefusal(`source-${input.operation}-failed`, {
    qualifier: `${path
      .basename(input.tool)
      .toLowerCase()
      .replace(/[^a-z0-9-]/g, '-')}-exit-${input.exitCode ?? 'signal'}`,
    cause: new Error(`${input.tool} exited ${input.exitCode ?? 'by a signal'}: ${text}`),
  });
}

/** The store is read by a node updating itself: nobody is there to answer a prompt. */
const SOURCE_CONNECTION = { connectTimeoutSeconds: 10 };

type VerifiedHead = Extract<ReleaseOriginReadOutcome, { status: 'ok' }>;

async function remoteFile(input: {
  source: Extract<NodeUpdateSource, { kind: 'ssh' }>;
  relative: string;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<Uint8Array> {
  const ssh = Bun.which('ssh');
  if (!ssh) throw new NodeUpdateRefusal('ssh-unavailable');
  const remote = await targetSsh({
    ssh,
    target: { sshHost: input.source.host },
    remote: buildRemoteShellCommand([
      '/bin/cat',
      '--',
      path.posix.join(input.source.root, input.relative),
    ]),
    headless: SOURCE_CONNECTION,
  });
  const result = await runFiniteCommand({
    argv: [remote.command, ...remote.args],
    timeoutMs: input.timeoutMs,
    descendants: remote.descendants,
    output: { capture: { maxBytes: 262_144 } },
    environment: 'ambient',
    ...(input.signal ? { signal: input.signal } : {}),
  });
  if (result.exitCode !== 0)
    throw sshSourceFailure({
      stderr: result.stderr,
      operation: 'read',
      tool: ssh,
      exitCode: result.exitCode,
    });
  return result.stdout;
}

export async function copyRemoteNodeUpdateSource(input: {
  source: Extract<NodeUpdateSource, { kind: 'ssh' }>;
  destination: string;
  publicKeyPem: string;
  signal?: AbortSignal;
  now?: Date;
}): Promise<{ head: VerifiedHead; bytes: number }> {
  const started = performance.now();
  const timeoutMs = input.source.timeoutMs ?? NODE_UPDATE_TRANSFER_TIMEOUT_MS;
  const remaining = () => {
    const value = timeoutMs - Math.ceil(performance.now() - started);
    if (value <= 0) throw new NodeUpdateRefusal('transfer-timeout');
    return value;
  };
  const maxBytes = input.source.maxBytes ?? 512 * 1024 ** 2;
  const channelBytes = await remoteFile({
    ...input,
    relative: 'channels/stable.json',
    timeoutMs: remaining(),
  });
  const channel = verifyReleaseOriginChannelStatement({
    raw: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(channelBytes)),
    publicKeyPem: input.publicKeyPem,
  });
  if (!channel)
    throw new NodeUpdateRefusal('source-verification', {
      qualifier: 'invalid-signature',
    });
  const manifestFile = `releases/${channel.version}.json`;
  const manifestBytes = await remoteFile({
    ...input,
    relative: manifestFile,
    timeoutMs: remaining(),
  });
  const manifest = verifyReleaseOriginManifestIdentity({
    raw: JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifestBytes)),
    publicKeyPem: input.publicKeyPem,
    requestedVersion: channel.version,
  });
  if ('status' in manifest)
    throw new NodeUpdateRefusal('source-verification', { qualifier: manifest.status });
  if (manifest.releaseDigest !== channel.releaseDigest)
    throw new NodeUpdateRefusal('source-identity-changed');
  const selection = nodeUpdateSourceSelection(channel, manifest);
  const objects = selection.objects;
  const metadata = selection.metadata.filter((file) => file !== manifestFile);
  if (
    objects.reduce((sum, object) => sum + object.bytes, 0) +
      channelBytes.byteLength +
      manifestBytes.byteLength +
      metadata.length * NODE_UPDATE_METADATA_MAX_BYTES >
    maxBytes
  )
    throw new NodeUpdateRefusal('transfer-budget-exceeded');
  const files = [manifestFile, ...metadata, ...objects.map((object) => object.file)];
  await mkdir(input.destination, { recursive: true });
  const rsync = Bun.which('rsync');
  if (!rsync) throw new NodeUpdateRefusal('rsync-unavailable');
  const ssh = Bun.which('ssh');
  if (!ssh) throw new NodeUpdateRefusal('ssh-unavailable');
  const transfer = async (selected: string[], maxSize: number) => {
    const shell = await targetRsh({
      ssh,
      target: { sshHost: input.source.host },
      headless: SOURCE_CONNECTION,
    });
    const result = await runFiniteCommand({
      argv: [
        rsync,
        '-r',
        ...shell.args,
        '-s',
        '--copy-links',
        '--ignore-missing-args',
        '--from0',
        '--files-from=-',
        `--max-size=${maxSize}`,
        '--',
        `${input.source.host}:${input.source.root.replace(/\/$/, '')}/`,
        `${input.destination}/`,
      ],
      stdin: new TextEncoder().encode(`${selected.join('\0')}\0`),
      timeoutMs: remaining(),
      descendants: shell.descendants,
      output: { capture: { maxBytes: 65_536 } },
      environment: 'ambient',
      ...(input.signal ? { signal: input.signal } : {}),
    });
    if (result.exitCode !== 0)
      throw sshSourceFailure({
        stderr: result.stderr,
        operation: 'transfer',
        tool: rsync,
        exitCode: result.exitCode,
      });
  };
  await transfer(metadata, NODE_UPDATE_METADATA_MAX_BYTES);
  const groups = new Map<number, string[]>();
  for (const object of objects) {
    const selected = groups.get(object.bytes) ?? [];
    selected.push(object.file);
    groups.set(object.bytes, selected);
  }
  for (const [size, selected] of groups) await transfer(selected, size);
  await mkdir(path.join(input.destination, 'channels'), { recursive: true });
  await writeFile(path.join(input.destination, 'channels/stable.json'), channelBytes);
  // The immutable manifest fetched for this identity also remains frozen during transfer.
  await mkdir(path.join(input.destination, 'releases'), { recursive: true });
  await writeFile(path.join(input.destination, manifestFile), manifestBytes);
  const bytes =
    channelBytes.byteLength +
    (await selectedNodeUpdateBytes(input.destination, files, input.signal));
  if (bytes > maxBytes) throw new NodeUpdateRefusal('transfer-budget-exceeded');
  const head = await readReleaseOrigin({
    ...(input.signal ? { signal: input.signal } : {}),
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
  return { head, bytes };
}
