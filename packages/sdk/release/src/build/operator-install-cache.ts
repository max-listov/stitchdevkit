import { randomUUID } from 'node:crypto';
import { readdir, readFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import {
  DirectoryBytesUnavailable,
  measureDirectoryBytes,
} from '../../../src/directory-bytes.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import { readNodeSettings } from '../node/settings/node-settings.ts';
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
const GIB = 1024 ** 3;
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

async function writeGenerations(
  file: string,
  lockfiles: readonly string[],
): Promise<void> {
  await writeFileAtomic(
    file,
    `${JSON.stringify({ schema: 'operator-install-cache/v1', lockfiles })}\n`,
    { mode: 0o600 },
  );
}

/** Put the packages out of the way in one rename, so deleting them needs no lock. False when there are none. */
async function retirePackages(root: string): Promise<boolean> {
  try {
    await rename(
      layout(root).packages,
      path.join(root, `.retired-${process.pid}-${randomUUID()}`),
    );
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

/** Run `action` with the cache held alone, or answer null at once while an install uses it. */
async function whileIdle<T>(root: string, action: () => Promise<T>): Promise<T | null> {
  try {
    return await withKernelFileLock(layout(root).lock, action, undefined, 0);
  } catch (error) {
    if (error instanceof KernelFileLockTimeoutError) return null;
    throw error;
  }
}

/** The bytes this node lets the cache take, from its setting `release-install-cache-limit`. */
async function nodeLimitBytes(): Promise<number> {
  const profile = await resolveHostAppsProfileFile({});
  return (
    readNodeSettings(
      path.dirname(profile),
      (settings) => settings['release-install-cache-limit'],
    ) * GIB
  );
}

async function packagesBytes(root: string): Promise<number> {
  try {
    return await measureDirectoryBytes(layout(root).packages, { onDisk: true });
  } catch (error) {
    if (error instanceof DirectoryBytesUnavailable && error.vanished) return 0;
    throw error;
  }
}

/**
 * Start the cache again when it takes more of the disk than the node allows.
 *
 * Asked after an install, because that is when it grew: a cache judged only before the next one would
 * lie over its limit for as long as nobody installs. While another install uses it nothing is done, and
 * the last one to finish finds it idle.
 */
async function keepWithin(root: string, limitBytes: number): Promise<void> {
  const retired = await whileIdle(root, async () => {
    if ((await packagesBytes(root)) <= limitBytes) return false;
    const moved = await retirePackages(root);
    await writeGenerations(layout(root).generations, []);
    return moved;
  });
  if (retired) await removeRetired(root);
}

/**
 * Count the lockfile against the cache, and start the cache again past its generations.
 *
 * Done only while no install uses the cache: the exclusive lock is asked for without waiting, and
 * an install already running keeps it shared, so the count is skipped this once and taken by the
 * next install that finds the cache idle. What an interrupted install left in the temporary
 * directory goes at the same moment, because nothing can be writing it.
 */
async function account(root: string, lockfile: string): Promise<boolean | null> {
  const files = layout(root);
  return whileIdle(root, async () => {
    const known = await readGenerations(files.generations);
    const counted = known.includes(lockfile) ? known : [...known, lockfile];
    const full = counted.length > LOCKFILE_GENERATIONS;
    const retired = full && (await retirePackages(root));
    await rm(files.temporary, { recursive: true, force: true });
    await writeGenerations(files.generations, full ? [lockfile] : counted);
    return retired;
  });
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
 * which never waits for them, takes it alone. It starts again past its lockfiles before an install, and
 * past `limitBytes` of the disk after one, so what is left between installs is within the limit.
 */
export async function withOperatorInstallCache<T>(
  input: {
    root?: string;
    lockfileDigest: string;
    /** What the cache may take of the disk; without it, the limit of this node. */
    limitBytes?: number;
    signal?: AbortSignal;
  },
  action: (cache: { packages: string; temporary: string }) => Promise<T>,
): Promise<T> {
  const root = input.root ?? operatorInstallCacheRoot();
  const files = layout(root);
  const limitBytes = input.limitBytes ?? (await nodeLimitBytes());
  await mkdirExactMode(root, { mode: 0o700, recursive: true });
  if (await account(root, input.lockfileDigest)) await removeRetired(root);
  const install = withKernelFileLock(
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
  try {
    await install;
  } catch (error) {
    /* A disk this cache filled fails every install, so a failed one makes room too. */
    // tolerates: the reason of the failed install is what the caller needs; the next install measures again.
    await keepWithin(root, limitBytes).catch(() => undefined);
    throw error;
  }
  await keepWithin(root, limitBytes);
  return install;
}
