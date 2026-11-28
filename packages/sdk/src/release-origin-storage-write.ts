import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, link, mkdir, open, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { durableFiles } from './durable-file.ts';
import { fileSha256 } from './file-sha256.ts';
import type { ReleaseOriginObject } from './release-origin-contract.ts';
import { originObjectPath } from './release-origin-storage.ts';

async function atomicImmutableFile(source: string, target: string): Promise<void> {
  await mkdir(path.dirname(target), { recursive: true });
  try {
    await link(source, target);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
      throw error;
    }
    const [existing, incoming] = await Promise.all([readFile(target), readFile(source)]);
    if (!existing.equals(incoming)) {
      throw new Error(
        `Immutable origin path already contains different bytes: ${target}`,
      );
    }
  }
  await durableFiles.sync(target);
}

export async function storeOriginObject(
  originRoot: string,
  source: string,
  name: string,
): Promise<ReleaseOriginObject> {
  const [sha256, sourceStat] = await Promise.all([fileSha256(source), stat(source)]);
  if (!sourceStat.isFile() || sourceStat.size < 1) {
    throw new Error(`Origin object source is not a non-empty file: ${source}`);
  }
  const target = originObjectPath(originRoot, sha256);
  await mkdir(path.dirname(target), { recursive: true });
  const temporary = `${target}.${randomUUID()}.next`;
  try {
    await copyFile(source, temporary);
    const temporaryHandle = await open(
      temporary,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      await temporaryHandle.sync();
    } finally {
      await temporaryHandle.close();
    }
    if ((await fileSha256(temporary)) !== sha256) {
      throw new Error(`Origin object changed while copying: ${name}`);
    }
    await atomicImmutableFile(temporary, target);
  } finally {
    await rm(temporary, { force: true });
  }
  return { name, sha256, bytes: sourceStat.size };
}

export async function publishImmutableManifest(
  source: string,
  target: string,
): Promise<void> {
  await atomicImmutableFile(source, target);
}
