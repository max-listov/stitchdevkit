import { close, fstat } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { acquireFileLease, probeFileLease } from '../../../src/lease-file.ts';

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

/** A held lease: giving it back removes its file. */
export interface HeldLease {
  /** Where the line is. */
  readonly stateRoot: string;
  readonly fd: number;
  readonly release: () => Promise<void>;
}

async function acquireLeaseFile(
  stateRoot: string,
  file: string,
  busyPrefix: string,
): Promise<HeldLease> {
  const lease = await acquireFileLease(file, {
    busyPrefix,
    directoryMode: runPlacesDirMode(),
    mode: 0o640,
  });
  return { stateRoot, ...lease };
}

/**
 * The lease this process already holds under a bare descriptor, because it was another program when it took it
 * (`run-rest-program.ts`). `null` when the descriptor is not that file.
 */
export async function adoptRunWaiterLease(
  stateRoot: string,
  waitId: string,
  fd: number,
): Promise<HeldLease | null> {
  const file = runWaiterLeaseFile(stateRoot, waitId);
  const named = await orNullWhenAbsent(() => stat(file));
  // tolerates: a descriptor that is not open is not the lease.
  const own = await promisify(fstat)(fd).catch(() => null);
  if (named === null || own === null || named.ino !== own.ino || named.dev !== own.dev)
    return null;
  let closed = false;
  return {
    stateRoot,
    fd,
    release: async () => {
      if (closed) return;
      closed = true;
      await promisify(close)(fd);
      await rm(file, { force: true });
    },
  };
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
  const lease = await acquireLeaseFile(
    stateRoot,
    runHolderLeaseFile(stateRoot, admissionId),
    'run-holder-lease-busy',
  );
  return lease.release;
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
  return probeFileLease(runHolderLeaseFile(stateRoot, admissionId));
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
): Promise<HeldLease> {
  return acquireLeaseFile(
    stateRoot,
    runWaiterLeaseFile(stateRoot, waitId),
    'run-waiter-lease-busy',
  );
}

/** Probe whether a queue waiter's optional kernel lease is `'held'`, `'released'`, or `'absent'`. */
export async function probeRunWaiterLease(
  stateRoot: string,
  waitId: string,
): Promise<'held' | 'released' | 'absent'> {
  return probeFileLease(runWaiterLeaseFile(stateRoot, waitId));
}

export async function removeRunWaiterLease(
  stateRoot: string,
  waitId: string,
): Promise<void> {
  await rm(runWaiterLeaseFile(stateRoot, waitId), { force: true });
}
