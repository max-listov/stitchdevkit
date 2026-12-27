import { randomUUID } from 'node:crypto';
import { readdir, readFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import {
  KernelFileLockTimeoutError,
  withKernelFileLock,
} from '../system/kernel-file-lock.ts';

/**
 * How many lockfiles one cache serves before it starts again. Bun's cache only grows: each
 * lockfile adds the packages it changed and nothing is taken out, so a cache kept forever holds
 * every version the project ever installed. A new cache costs one install from the network.
 */
const LOCKFILE_GENERATIONS = 8;
/** An install waits this long for a cache being started again: that holds the lock for one rename. */
const RESET_WAIT_MS = 60_000;

const GenerationsSchema = z.strictObject({
  schema: z.literal('operator-install-cache/v1'),
  lockfiles: z.array(Sha256HexSchema),
});

/** Where the disposable installs of this user keep the packages they downloaded. */
export function operatorInstallCacheRoot(
  environment: { home?: string; cacheHome?: string } = {},
): string {
  return path.join(
    environment.cacheHome ??
      Bun.env.XDG_CACHE_HOME ??
      path.join(environment.home ?? os.homedir(), '.cache'),
    'stitchdevkit',
    'install-cache',
  );
}

function layout(root: string) {
  return {
    lock: path.join(root, '.lock'),
    generations: path.join(root, 'generations.json'),
    packages: path.join(root, 'bun'),
    temporary: path.join(root, 'tmp'),
  };
}

async function readGenerations(file: string): Promise<readonly string[]> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const parsed = GenerationsSchema.safeParse(parseJsonOrNull(text));
  /* A record this version cannot read is a cache it cannot bound: it is started again. */
  return parsed.success
    ? parsed.data.lockfiles
    : Array(LOCKFILE_GENERATIONS + 1).fill('');
}

/**
 * Count the lockfile against the cache, and start the cache again past its generations.
 *
 * Done only while no install uses the cache: the exclusive lock is asked for without waiting, and
 * an install already running keeps it shared, so the count is skipped this once and taken by the
 * next install that finds the cache idle. What an interrupted install left in the temporary
 * directory goes at the same moment, because nothing can be writing it.
 */
async function account(root: string, lockfile: string): Promise<string | null> {
  const files = layout(root);
  try {
    return await withKernelFileLock(
      files.lock,
      async () => {
        const known = await readGenerations(files.generations);
        const counted = known.includes(lockfile) ? known : [...known, lockfile];
        let retired: string | null = null;
        let kept = counted;
        if (counted.length > LOCKFILE_GENERATIONS) {
          retired = path.join(root, `.retired-${process.pid}-${randomUUID()}`);
          try {
            await rename(files.packages, retired);
          } catch (error) {
            if (!isMissing(error)) throw error;
            retired = null;
          }
          kept = [lockfile];
        }
        await rm(files.temporary, { recursive: true, force: true });
        await writeFileAtomic(
          files.generations,
          `${JSON.stringify({ schema: 'operator-install-cache/v1', lockfiles: kept })}\n`,
          { mode: 0o600 },
        );
        return retired;
      },
      undefined,
      0,
    );
  } catch (error) {
    if (error instanceof KernelFileLockTimeoutError) return null;
    throw error;
  }
}

/** Remove what an earlier reset renamed away and did not finish deleting, and this one's. */
async function removeRetired(root: string): Promise<void> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }
  await Promise.all(
    names
      .filter((name) => name.startsWith('.retired-'))
      .map((name) => rm(path.join(root, name), { recursive: true, force: true })),
  );
}

/**
 * Run a frozen install with this user's install cache, kept between runs.
 *
 * A disposable install used to start from an empty cache it deleted afterwards, so every
 * release downloaded every package again: 61 and 69 s of a consumer's two releases 19 minutes
 * apart with the same `bun.lock`. Bun links a package it already holds instead of downloading
 * it, and the tree it builds is still the one the frozen lockfile names. The cache is shared by
 * the user's installs as Bun's own global cache is; each one holds it shared, and only a reset,
 * which never waits for them, takes it alone.
 */
export async function withOperatorInstallCache<T>(
  input: { root?: string; lockfileDigest: string; signal?: AbortSignal },
  action: (cache: { packages: string; temporary: string }) => Promise<T>,
): Promise<T> {
  const root = input.root ?? operatorInstallCacheRoot();
  const files = layout(root);
  await mkdirExactMode(root, { mode: 0o700, recursive: true });
  const retired = await account(root, input.lockfileDigest);
  if (retired !== null) await removeRetired(root);
  return withKernelFileLock(
    files.lock,
    async () => {
      await mkdirExactMode(files.packages, { mode: 0o700, recursive: true });
      await mkdirExactMode(files.temporary, { mode: 0o700, recursive: true });
      return action({ packages: files.packages, temporary: files.temporary });
    },
    input.signal,
    RESET_WAIT_MS,
    { mode: 'shared', trace: false },
  );
}
