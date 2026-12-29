import { constants } from 'node:fs';
import { type FileHandle, open, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { sweepAtomicStaging, writeFileAtomic } from 'stitchkit/files';
import { ProcessInstanceSchema, probeProcessOwner } from 'stitchkit/process';
import { z } from 'zod';
import { readBoundedRegularBytes } from '../../../src/bounded-file.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import {
  lstatOrNull,
  orNullWhenAbsent,
  readdirOrEmpty,
} from '../../../src/fs-presence.ts';
import { keepFileOpen } from '../../../src/held-file.ts';
import { kernelFlock } from '../../../src/kernel-flock.ts';
import { nodeTargetRoot, underNodeRoot } from '../../../src/node-target-root.ts';
import { osAccountOf } from '../../../src/os-account.ts';
import { holderStatus } from '../process/process-owner-probe.ts';
import {
  NamedRunIdSchema,
  type NamedRunUnavailableReason,
  NodeNamedRunSchema,
} from './named-run-contract.ts';

const RECORD_LIMIT_BYTES = 4_096;
const DIRECTORY_MODE = 0o700;
const RECORD_MODE = 0o600;
const RECORD_FILE = 'run.json';
const ABANDONED_AGE_MS = 60 * 60_000;

const NamedRunRecordSchema = z.strictObject({
  schema: z.literal('node-named-run/v1'),
  run: NodeNamedRunSchema,
  process: ProcessInstanceSchema,
});
export type NamedRunRecord = z.infer<typeof NamedRunRecordSchema>;

export class NamedRunFailure extends Error {
  constructor(
    readonly reason: NamedRunUnavailableReason,
    cause?: unknown,
  ) {
    super(reason, { cause });
    this.name = 'NamedRunFailure';
  }
}

export const namedRunSupported = () =>
  process.platform === 'darwin' || process.platform === 'linux';

/**
 * A shell, a release gate and a monitoring service of one account name one directory, whatever
 * their HOME: under the account's home as the node root holds it, beside `run-progress`, so a
 * staged node (`DEVKIT_NODE_ROOT`) keeps its named runs inside its own root.
 */
export async function namedRunDirectory(): Promise<string> {
  const uid = process.geteuid?.();
  if (uid === undefined) throw new NamedRunFailure('unsupported-platform');
  const { home } = await osAccountOf(uid).catch((cause: unknown) => {
    throw new NamedRunFailure('store-unreadable', cause);
  });
  return path.join(
    underNodeRoot(nodeTargetRoot(), home),
    '.local',
    'state',
    'stitchdevkit',
    'named-runs',
  );
}

const leasePath = (directory: string, id: string) =>
  path.join(directory, NamedRunIdSchema.parse(id));

const recordPath = (directory: string, id: string) =>
  path.join(leasePath(directory, id), RECORD_FILE);

function isOwnedDirectory(metadata: {
  uid: number;
  mode: number;
  isDirectory(): boolean;
}) {
  return (
    metadata.isDirectory() &&
    metadata.uid === process.geteuid?.() &&
    (metadata.mode & 0o777) === DIRECTORY_MODE
  );
}

async function assertNamedRunDirectory(directory: string): Promise<boolean> {
  const metadata = await lstatOrNull(directory);
  if (metadata === null) return false;
  if (!isOwnedDirectory(metadata)) throw new NamedRunFailure('store-unreadable');
  return true;
}

export async function namedRunIds(directory: string): Promise<string[]> {
  if (!(await assertNamedRunDirectory(directory))) return [];
  const ids = (await readdirOrEmpty(directory)).filter((name) => !name.startsWith('.'));
  if (ids.some((id) => !NamedRunIdSchema.safeParse(id).success))
    throw new NamedRunFailure('record-invalid');
  return ids;
}

export async function readNamedRunRecord(
  directory: string,
  id: string,
): Promise<NamedRunRecord | null> {
  const file = recordPath(directory, id);
  const metadata = await lstatOrNull(file);
  if (metadata === null || !(await namedRunLeaseHeld(directory, id))) return null;
  if (
    !metadata.isFile() ||
    metadata.uid !== process.geteuid?.() ||
    (metadata.mode & 0o777) !== RECORD_MODE
  )
    throw new NamedRunFailure('store-unreadable');
  /*
   * `writeFileAtomic(..., { replace: false })` publishes by linking the staged file and then
   * unlinking it; that unlink moves `ctime` without touching a byte, so compare size and mtime.
   */
  const bytes = await orNullWhenAbsent(() =>
    readBoundedRegularBytes(file, RECORD_LIMIT_BYTES, { sharedInode: true }),
  );
  if (bytes === null) return null;
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const record = NamedRunRecordSchema.parse(JSON.parse(text));
    if (record.run.id !== id) throw new Error('record ID differs from its file name');
    return record;
  } catch (cause) {
    throw new NamedRunFailure('record-invalid', cause);
  }
}

function openLease(directory: string) {
  return open(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
}

/** A shared probe never excludes another reader. The publisher's lease is exclusive. */
export async function namedRunLeaseHeld(directory: string, id: string): Promise<boolean> {
  const handle = await orNullWhenAbsent(() => openLease(leasePath(directory, id)));
  if (handle === null) return false;
  try {
    if (!isOwnedDirectory(await handle.stat()))
      throw new NamedRunFailure('store-unreadable');
    return !(await kernelFlock()).tryLock(handle.fd, 'shared');
  } finally {
    await handle.close();
  }
}

/** Hold the exclusive lease before the atomic record appears. A closed descriptor ends the run. */
export async function registerNamedRun(
  directory: string,
  record: NamedRunRecord,
): Promise<() => Promise<void>> {
  const id = record.run.id;
  const lease = leasePath(directory, id);
  await mkdirExactMode(directory, { mode: DIRECTORY_MODE, recursive: true });
  await assertNamedRunDirectory(directory);
  await mkdirExactMode(lease, { mode: DIRECTORY_MODE, recursive: false });
  let handle: FileHandle | undefined;
  try {
    handle = await openLease(lease);
    if (!(await kernelFlock()).tryLock(handle.fd, 'exclusive'))
      throw new NamedRunFailure('store-unreadable');
    await writeFileAtomic(recordPath(directory, id), JSON.stringify(record), {
      mode: RECORD_MODE,
      replace: false,
      durability: 'none',
    });
  } catch (error) {
    await handle?.close();
    await removeNamedRunRecord(directory, id);
    throw error;
  }
  const held = handle;
  const letGo = keepFileOpen(held);
  return async () => {
    letGo();
    await held.close();
    await removeNamedRunRecord(directory, id);
  };
}

async function removeNamedRunRecord(directory: string, id: string): Promise<void> {
  await orNullWhenAbsent(() => unlink(recordPath(directory, id)));
  await orNullWhenAbsent(() => rmdir(leasePath(directory, id)));
}

/** Unknown is a read failure here. An existing PID is never enough to show a run. */
export async function namedRunOwnerStatus(
  record: NamedRunRecord,
  probe: typeof probeProcessOwner = probeProcessOwner,
): Promise<'live' | 'gone' | 'unknown'> {
  return holderStatus(probe, record.run.pid, record.process).catch((cause: unknown) => {
    throw new NamedRunFailure('process-unavailable', cause);
  });
}

/** A later root reclaims abandoned directories whose kernel lease has ended. */
export async function sweepAbandonedNamedRuns(directory: string): Promise<void> {
  const old = Date.now() - ABANDONED_AGE_MS;
  let reclaimed = 0;
  for (const id of await namedRunIds(directory)) {
    const lease = leasePath(directory, id);
    const published = await lstatOrNull(recordPath(directory, id));
    if (published === null) {
      const unfinished = await lstatOrNull(lease);
      // A creator may have just made the directory and may still be taking its lease.
      if (unfinished === null || unfinished.mtimeMs >= old) continue;
    }
    if (await namedRunLeaseHeld(directory, id)) continue;
    /*
     * Only the holder of the lease writes in its directory, so a lease nobody holds leaves staging
     * that no one will finish, however new. An owner killed between publishing its record and
     * removing the staged copy (`replace: false` links, then unlinks) left one seconds old, and the
     * hour this kept it for left the directory unremovable.
     */
    await sweepAtomicStaging({ directory: lease, olderThanMs: 1 });
    await removeNamedRunRecord(directory, id);
    reclaimed += 1;
    if (reclaimed === 16) break;
  }
}
