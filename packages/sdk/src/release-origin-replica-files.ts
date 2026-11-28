import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, open, rename, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { fileSha256 } from './file-sha256.ts';
import type { ReleaseOriginObject } from './release-origin-contract.ts';
import { originObjectPath } from './release-origin-storage.ts';

/**
 * What happened to one immutable file, which is three things and not two.
 *
 * `diverged` is the one worth having a name for. Two stores signed by the same
 * key can still be two different histories, and a copy that silently kept the
 * bytes already there would build a channel out of two chains — verification
 * would then fail somewhere downstream with a message about a corrupt manifest,
 * which says nothing about the machine having a store of its own.
 */
type ImmutableCopy = 'copied' | 'identical' | 'diverged';

export class DivergedFile extends Error {
  readonly file: string;
  constructor(file: string) {
    super(`The target already holds different bytes at ${file}`);
    this.file = file;
  }
}

async function copyImmutable(
  source: string,
  target: string,
  options: { signal?: AbortSignal },
): Promise<ImmutableCopy> {
  options.signal?.throwIfAborted();
  if (await Bun.file(target).exists()) {
    const [here, there] = await Promise.all([stat(target), stat(source)]);
    if (here.size !== there.size) return 'diverged';
    const [targetDigest, sourceDigest] = await Promise.all([
      fileSha256(target, options),
      fileSha256(source, options),
    ]);
    return targetDigest === sourceDigest ? 'identical' : 'diverged';
  }
  await mkdirExactMode(path.dirname(target), { mode: 0o755, recursive: true });
  const temporary = `${target}.${process.pid}.${randomUUID()}.next`;
  try {
    await copyFile(source, temporary);
    options.signal?.throwIfAborted();
    const handle = await open(temporary, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
  return 'copied';
}

export async function copyImmutableOrThrow(
  source: string,
  target: string,
  options: { signal?: AbortSignal } = {},
): Promise<ImmutableCopy> {
  const outcome = await copyImmutable(source, target, options);
  if (outcome === 'diverged') throw new DivergedFile(target);
  return outcome;
}

export async function copyVerifiedObject(input: {
  sourcePath: string;
  targetRoot: string;
  object: ReleaseOriginObject;
  signal?: AbortSignal;
}): Promise<boolean> {
  const target = originObjectPath(input.targetRoot, input.object.sha256);
  const copied = await copyImmutableOrThrow(input.sourcePath, target, {
    signal: input.signal,
  });
  if ((await fileSha256(target, { signal: input.signal })) !== input.object.sha256) {
    await rm(target, { force: true });
    throw new Error(
      `Replicated origin object does not match its digest: ${input.object.name}`,
    );
  }
  return copied === 'copied';
}
