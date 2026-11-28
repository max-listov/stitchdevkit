import { constants } from 'node:fs';
import { open, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { canonicalDigest, lstatOrNull } from '../../../src/index.ts';
import { deployLockFile } from '../engine/layout.ts';
import { ownedLogStateFile } from '../node/logs/log-generation-storage.ts';
import {
  KernelFileLockTimeoutError,
  withKernelFileLock,
} from '../system/kernel-file-lock.ts';
import { describeFailure } from '../terminal/failure-text.ts';
import type {
  LogFile,
  LogInventory,
  ResetCheck,
  ResetFileResult,
  ResetOutcome,
  ResetPreview,
} from './baseline-contract.ts';
import { isBelowAnyRoot } from './log-file-safety.ts';
import { collectLogInventory, type OwnedRouteLog } from './log-files.ts';
import {
  checkProcesses,
  checkRouteWriters,
  recordProcessesBefore,
  restartLedgers,
  verifyFile,
} from './reset-checks.ts';
import type { AppliedReset, ResetHost } from './reset-host.ts';
import { EpochResetRefusal } from './reset-refusal.ts';

const UNTOUCHED_LISTING_LIMIT = 200;
/** The deploy lock is a refusal when held, never a queue: a release can run for minutes. */
const NO_WAIT_MS = 0;

/**
 * What the digest binds: every file the reset would change, by identity and action.
 * A truncated file keeps growing between preview and execute, so its size is not part of
 * the identity; a rotation is static, so its size is.
 */
function resetDigest(files: readonly LogFile[]): string {
  return canonicalDigest(
    files
      .filter((file) => file.action !== 'read-only')
      .map((file) => ({
        ...file,
        bytes: file.action === 'truncate' ? null : file.bytes,
      })),
  );
}

/** Files that sit beside the project's own under its state root and that no declaration names. */
async function untouchedBeside(
  runtimeRoot: string,
  files: readonly LogFile[],
): Promise<string[]> {
  const stateRoot = path.join(runtimeRoot, 'state');
  const named = new Set(files.map((file) => file.path));
  const directories = new Set(
    files
      .map((file) => path.dirname(file.path))
      .filter((dir) => isBelowAnyRoot(dir, [stateRoot])),
  );
  const found: string[] = [];
  for (const directory of [...directories].sort()) {
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isFile() && !named.has(file)) found.push(file);
    }
  }
  return found.sort().slice(0, UNTOUCHED_LISTING_LIMIT);
}

export async function previewReset(host: ResetHost): Promise<ResetPreview> {
  const inventory = await collectLogInventory(host);
  return {
    schema: 'epoch-reset-preview/v1',
    files: inventory.files,
    untouched: await untouchedBeside(host.subject.runtimeRoot, inventory.files),
    blocked: inventory.blocked,
    unavailable: inventory.unavailable,
    digest: resetDigest(inventory.files),
  };
}

/** The truncated file keeps its inode: writers hold the descriptor, and a new file would leave them writing to nothing. */
async function truncateInPlace(file: LogFile): Promise<void> {
  const handle = await open(
    file.path,
    constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = await handle.stat();
    if (
      !metadata.isFile() ||
      metadata.nlink !== 1 ||
      metadata.dev !== file.dev ||
      metadata.ino !== file.ino
    )
      throw new Error('file changed since the inventory');
    await handle.truncate(0);
  } finally {
    await handle.close();
  }
}

async function removeRotation(file: LogFile): Promise<void> {
  const metadata = await lstatOrNull(file.path);
  if (
    !metadata?.isFile() ||
    metadata.nlink !== 1 ||
    metadata.dev !== file.dev ||
    metadata.ino !== file.ino
  )
    throw new Error('file changed since the inventory');
  await unlink(file.path);
}

/** Every ledger lock the route writers share, taken in one canonical order. */
function withLedgerLocks<T>(
  routeLogs: readonly OwnedRouteLog[],
  action: () => Promise<T>,
): Promise<T> {
  const locks = [
    ...new Set(
      routeLogs.map(
        (route) => `${ownedLogStateFile(route.stateRoot, route.source.sourceId)}.lock`,
      ),
    ),
  ].sort();
  const acquire = (index: number): Promise<T> => {
    const lock = locks[index];
    return lock === undefined
      ? action()
      : withKernelFileLock(lock, () => acquire(index + 1));
  };
  return acquire(0);
}

/**
 * Re-lists under the locks, refuses on any difference from the previewed list or on a process
 * that cannot be proven present, then changes files one by one.
 */
async function applyReset(host: ResetHost, digest: string): Promise<AppliedReset> {
  const inventory: LogInventory = await collectLogInventory(host);
  if (inventory.blocked.length > 0)
    throw new EpochResetRefusal(
      'blocked-files',
      inventory.blocked.map((entry) => `${entry.path} (${entry.reason})`).join(', '),
    );
  const current = resetDigest(inventory.files);
  if (current !== digest)
    throw new EpochResetRefusal('inventory-drift', `previewed ${digest}, now ${current}`);

  const processesBefore = recordProcessesBefore(
    host.subject,
    await host.readPm2(),
    inventory.unavailable,
  );
  const results: ResetFileResult[] = [];
  let failed = false;
  for (const file of inventory.files) {
    const base = { path: file.path, action: file.action, verified: false };
    if (file.action === 'read-only') {
      results.push({ ...base, done: 'untouched', verified: true });
    } else if (failed) {
      results.push({ ...base, done: 'not-attempted' });
    } else {
      try {
        await (file.action === 'truncate' ? truncateInPlace(file) : removeRotation(file));
        results.push({
          ...base,
          done: file.action === 'truncate' ? 'truncated' : 'removed',
        });
      } catch (cause) {
        failed = true;
        results.push({ ...base, done: 'failed', detail: describeFailure(cause) });
      }
    }
  }
  return { files: inventory.files, results, processesBefore };
}

/** What the reset left behind, checked: each file's inode or absence, the ledgers, the writers and the processes. */
async function verifyApplied(
  host: ResetHost,
  applied: AppliedReset,
  digest: string,
): Promise<{ files: ResetFileResult[]; checks: ResetCheck[] }> {
  const byPath = new Map(applied.files.map((file) => [file.path, file]));
  const files = await Promise.all(
    applied.results.map((result) => {
      const file = byPath.get(result.path);
      return file ? verifyFile(file, result) : result;
    }),
  );
  const checks = [
    ...(await restartLedgers(host, applied)),
    ...(await checkRouteWriters(host, applied, digest)),
    ...(await checkProcesses(host, applied)),
  ];
  return { files, checks };
}

/**
 * Empty the project's log files, exactly the list that was previewed.
 *
 * Runs under `.deploy.lock`, so no release starts mid-reset, and under every route
 * ledger lock while files change. The list is rebuilt under those locks and any
 * difference from `digest` refuses the whole reset before the first byte is touched.
 * `complete` is reported only when every operation ran and every check passed;
 * a failed operation is `partial`, an unproven check is `ambiguous`. Once files have been
 * changed nothing escapes as an error: a post-check that itself fails is an unproven check,
 * so the caller always learns that the logs may be reset.
 */
export async function executeReset(
  host: ResetHost,
  input: { digest: string },
): Promise<ResetOutcome> {
  let holdsDeployLock = false;
  try {
    return await withKernelFileLock(
      deployLockFile(host.subject.runtimeRoot),
      async () => {
        holdsDeployLock = true;
        return resetUnderLock(host, input.digest);
      },
      undefined,
      NO_WAIT_MS,
    );
  } catch (error) {
    if (!holdsDeployLock && error instanceof KernelFileLockTimeoutError)
      throw new EpochResetRefusal(
        'deploy-lock-held',
        'a release or maintenance run owns this deployment',
      );
    throw error;
  }
}

async function resetUnderLock(host: ResetHost, digest: string): Promise<ResetOutcome> {
  const applied = await withLedgerLocks(host.routeLogs, () => applyReset(host, digest));
  const { files, checks } = await verifyApplied(host, applied, digest).catch(
    (cause: unknown) => ({
      files: applied.results,
      checks: [{ subject: 'post-checks', ok: false, detail: describeFailure(cause) }],
    }),
  );
  const operationFailed = files.some(
    (file) => file.done === 'failed' || file.done === 'not-attempted',
  );
  const unproven =
    checks.some((check) => !check.ok) || files.some((file) => !file.verified);
  return {
    schema: 'epoch-reset-outcome/v1',
    status: operationFailed ? 'partial' : unproven ? 'ambiguous' : 'complete',
    digest,
    files,
    checks,
  };
}
