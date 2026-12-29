import { constants } from 'node:fs';
import { type FileHandle, open, rm } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { keepFileOpen } from '../../../src/held-file.ts';
import { kernelFlock } from '../../../src/kernel-flock.ts';

function runPlacesDirMode(): number {
  return process.platform === 'linux' ? 0o2770 : 0o770;
}

function runHolderLeaseFile(stateRoot: string, admissionId: string): string {
  return path.join(stateRoot, 'run-places', `lease-${z.uuid().parse(admissionId)}.lock`);
}

function runWaiterLeaseFile(stateRoot: string, waitId: string): string {
  return path.join(
    stateRoot,
    'run-places',
    `waiter-lease-${z.uuid().parse(waitId)}.lock`,
  );
}

async function acquireLeaseFile(
  file: string,
  busyPrefix: string,
): Promise<() => Promise<void>> {
  await mkdirExactMode(path.dirname(file), {
    mode: runPlacesDirMode(),
    recursive: true,
  });
  const cloexec =
    'O_CLOEXEC' in constants && typeof constants.O_CLOEXEC === 'number'
      ? constants.O_CLOEXEC
      : 0;
  const handle: FileHandle = await open(
    file,
    constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW | cloexec,
    0o640,
  );
  const flock = await kernelFlock();
  try {
    if (!flock.tryLock(handle.fd, 'exclusive')) {
      throw new Error(`${busyPrefix}: ${file}`);
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
  const letGo = keepFileOpen(handle);
  let closed = false;
  return async () => {
    if (closed) return;
    closed = true;
    letGo();
    try {
      flock.unlock(handle.fd);
    } finally {
      await handle.close();
      await rm(file, { force: true });
    }
  };
}

async function probeLeaseFile(file: string): Promise<'held' | 'released' | 'absent'> {
  const handle = await orNullWhenAbsent(() =>
    open(file, constants.O_RDONLY | constants.O_NOFOLLOW),
  );
  if (handle === null) return 'absent';
  try {
    const flock = await kernelFlock();
    const sharedAcquired = flock.tryLock(handle.fd, 'shared');
    if (sharedAcquired) {
      flock.unlock(handle.fd);
      return 'released';
    }
    return 'held';
  } finally {
    await handle.close();
  }
}

/**
 * Hold an exclusive kernel `flock` beside a queue-only run admission for the lifetime of the slot.
 *
 * The kernel releases the lock the instant the process terminates (including `SIGKILL`, even
 * before its parent reaps a zombie), so waiting runs and `readNodeQueue()` can prove a dead holder
 * immediately without Linux cgroups.
 */
export async function acquireRunHolderLease(
  stateRoot: string,
  admissionId: string,
): Promise<() => Promise<void>> {
  return acquireLeaseFile(
    runHolderLeaseFile(stateRoot, admissionId),
    'run-holder-lease-busy',
  );
}

/**
 * Probe whether a holder's optional kernel lease is still held:
 * - `'absent'`: no lease file exists (e.g. a cgroup-backed admission); fall back to process probe.
 * - `'held'`: an exclusive lock is active on the lease file.
 * - `'released'`: the lease file exists and a shared probe succeeded, proving the owner is gone.
 */
export async function probeRunHolderLease(
  stateRoot: string,
  admissionId: string,
): Promise<'held' | 'released' | 'absent'> {
  return probeLeaseFile(runHolderLeaseFile(stateRoot, admissionId));
}

export async function removeRunHolderLease(
  stateRoot: string,
  admissionId: string,
): Promise<void> {
  await rm(runHolderLeaseFile(stateRoot, admissionId), { force: true });
}

/**
 * Hold an exclusive `O_CLOEXEC` kernel `flock` beside a queue waiter entry so liveness checks
 * prove active or `SIGKILL`-terminated waiters in microseconds without spawning `ps` under the
 * shared `run-admissions` lock.
 */
export async function acquireRunWaiterLease(
  stateRoot: string,
  waitId: string,
): Promise<() => Promise<void>> {
  return acquireLeaseFile(runWaiterLeaseFile(stateRoot, waitId), 'run-waiter-lease-busy');
}

/** Probe whether a queue waiter's optional kernel lease is `'held'`, `'released'`, or `'absent'`. */
export async function probeRunWaiterLease(
  stateRoot: string,
  waitId: string,
): Promise<'held' | 'released' | 'absent'> {
  return probeLeaseFile(runWaiterLeaseFile(stateRoot, waitId));
}

export async function removeRunWaiterLease(
  stateRoot: string,
  waitId: string,
): Promise<void> {
  await rm(runWaiterLeaseFile(stateRoot, waitId), { force: true });
}
