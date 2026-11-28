import { lstat, readdir, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runScratchRoot } from '../../packages/sdk/src/run-scratch-root.ts';
import { RUN_SCRATCH_OWNER_FILE } from '../../packages/sdk/src/run-scratch-sweep.ts';

async function clearOwnedInstallCache(cache: string): Promise<void> {
  const root = await realpath(cache);
  const scratch = await realpath(os.tmpdir());
  const ownerRoot = path.dirname(root);
  const marker = path.join(ownerRoot, RUN_SCRATCH_OWNER_FILE);
  const [directory, ownership] = await Promise.all([lstat(cache), lstat(marker)]);
  const uid = process.getuid?.();
  if (
    uid === undefined ||
    !directory.isDirectory() ||
    directory.isSymbolicLink() ||
    directory.uid !== uid ||
    !ownership.isFile() ||
    ownership.isSymbolicLink() ||
    ownership.uid !== uid ||
    path.dirname(ownerRoot) !== runScratchRoot(scratch) ||
    !path.basename(root).startsWith('case-')
  )
    throw new Error('test-install-cache-not-owned');
  const owner: unknown = JSON.parse(await readFile(marker, 'utf8'));
  if (
    typeof owner !== 'object' ||
    owner === null ||
    !('schema' in owner) ||
    owner.schema !== 'run-scratch-owner/v1' ||
    !('pid' in owner) ||
    owner.pid !== process.pid ||
    !('prefix' in owner) ||
    owner.prefix !== 'bun-test-install-cache' ||
    !path.basename(ownerRoot).startsWith('bun-test-install-cache-')
  )
    throw new Error('test-install-cache-not-owned');
  const entries = await readdir(root);
  await Promise.all(
    entries
      .filter((entry) => entry !== RUN_SCRATCH_OWNER_FILE)
      .map((entry) => rm(path.join(root, entry), { recursive: true, force: true })),
  );
}

/** Release only this test's completed bytes; the isolated file retains their owning lease. */
export async function withReleasedInstallCache<T>(
  action: () => Promise<T>,
  cache = Bun.env.BUN_INSTALL_CACHE_DIR,
): Promise<T> {
  if (!cache) throw new Error('test-install-cache-not-owned');
  const settled = await Promise.resolve()
    .then(action)
    .then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
  try {
    await clearOwnedInstallCache(cache);
  } catch (cleanupError) {
    if ('error' in settled)
      throw new AggregateError(
        [settled.error, cleanupError],
        'test-install-cache-cleanup-failed',
        { cause: settled.error },
      );
    throw cleanupError;
  }
  if ('error' in settled) throw settled.error;
  return settled.value;
}
