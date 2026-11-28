import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { sha256Hex } from '../../../../src/canonical-json.ts';
import { isMissing } from '../../../../src/fs-presence.ts';
import {
  type OwnedLogGenerationState,
  OwnedLogGenerationStateSchema,
  type RetainedLogGeneration,
} from './log-generation-contract.ts';

export function ownedLogStateFile(stateRoot: string, sourceId: string): string {
  if (!path.isAbsolute(stateRoot) || path.normalize(stateRoot) !== stateRoot)
    throw new Error('generation owner requires canonical absolute state root');
  const key = sha256Hex(sourceId);
  return path.join(stateRoot, 'runtime', 'log-generations', key, 'state.json');
}
export async function readOwnedLogState(
  file: string,
): Promise<OwnedLogGenerationState | null> {
  const contents = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (isMissing(error)) return null;
    throw error;
  });
  return contents === null
    ? null
    : OwnedLogGenerationStateSchema.parse(JSON.parse(contents));
}
export async function writeOwnedLogState(
  file: string,
  state: OwnedLogGenerationState,
): Promise<void> {
  await writeFileAtomic(
    file,
    JSON.stringify(OwnedLogGenerationStateSchema.parse(state)),
    { mode: 0o640, durability: 'directory' },
  );
}
export async function snapshotOwnedGeneration(input: {
  file: string;
  ordinal: number;
  sourceId: string;
  sealed: boolean;
  maxBytes: number;
  previous?: RetainedLogGeneration;
  signal?: AbortSignal;
  timeoutMs?: number;
}): Promise<RetainedLogGeneration> {
  const deadline = Date.now() + (input.timeoutMs ?? 10_000);
  if ((await realpath(path.dirname(input.file))) !== path.dirname(input.file))
    throw new Error('generation parent contains a symlink');
  const handle = await open(input.file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const metadata = await handle.stat();
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > input.maxBytes)
      throw new Error('generation file exceeds owner byte bound or is not regular');
    if (
      input.previous &&
      (metadata.dev !== input.previous.device ||
        metadata.ino !== input.previous.inode ||
        metadata.size < input.previous.size)
    )
      throw new Error('generation identity/truncation drift');
    const full = createHash('sha256');
    const old = createHash('sha256');
    const prefix = createHash('sha256');
    const buffer = Buffer.alloc(64 * 1024);
    let offset = 0;
    while (offset < metadata.size) {
      input.signal?.throwIfAborted();
      if (Date.now() >= deadline)
        throw new Error('generation snapshot deadline exceeded');
      const { bytesRead } = await handle.read(
        buffer,
        0,
        Math.min(buffer.length, metadata.size - offset),
        offset,
      );
      if (bytesRead === 0) throw new Error('generation changed while captured');
      full.update(buffer.subarray(0, bytesRead));
      if (offset < 4096)
        prefix.update(buffer.subarray(0, Math.min(bytesRead, 4096 - offset)));
      if (input.previous && offset < input.previous.size)
        old.update(buffer.subarray(0, Math.min(bytesRead, input.previous.size - offset)));
      offset += bytesRead;
    }
    if (
      input.previous &&
      (!input.previous.contentDigest ||
        old.digest('hex') !== input.previous.contentDigest)
    )
      throw new Error('generation prior content changed');
    const after = await handle.stat();
    if (
      after.dev !== metadata.dev ||
      after.ino !== metadata.ino ||
      after.size < metadata.size ||
      (input.sealed && after.size !== metadata.size)
    )
      throw new Error('generation changed while sealed');
    return {
      id: sha256Hex(`${input.sourceId}:${input.ordinal}:${metadata.dev}:${metadata.ino}`),
      ordinal: input.ordinal,
      file: input.file,
      compression: 'raw',
      device: metadata.dev,
      inode: metadata.ino,
      size: metadata.size,
      prefixBytes: Math.min(4096, metadata.size),
      prefixDigest: prefix.digest('hex'),
      contentDigest: full.digest('hex'),
      sealed: input.sealed,
    };
  } finally {
    await handle.close();
  }
}
