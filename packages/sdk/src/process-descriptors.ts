import type { BigIntStats } from 'node:fs';
import { readdir, readFile, readlink, stat } from 'node:fs/promises';
import { isMissing } from './fs-presence.ts';

/*
 * What every Linux reader of a process's open descriptors shares: where they are listed, how
 * a refusal is told from a process that left, and how an access mode is cut out of
 * `fdinfo`. What a refusal MEANS is the caller's: a writer inspection must fail on a process
 * it may not open, a listener classification may skip it, a lock-holder check treats a
 * vanished descriptor as not held. Each caller reads the three states below and decides.
 */

/** One read of the process table: a value, a process or descriptor that is gone, or a read the kernel refuses to this caller. */
export type ProcessRead<T> =
  | { readonly state: 'read'; readonly value: T }
  | { readonly state: 'gone' }
  | { readonly state: 'refused'; readonly code: 'EACCES' | 'EPERM' };

/**
 * What a failed `/proc` read says. `ENOENT` and `ESRCH` mean the process (or descriptor) left
 * between listing and reading; `EACCES` and `EPERM` mean the caller may not look. Any other
 * failure is a fault in the read itself: `null`, and the caller lets it propagate.
 */
function classifyReadFailure(error: unknown): ProcessRead<never> | null {
  const code = error instanceof Error && 'code' in error ? error.code : undefined;
  if (isMissing(error) || code === 'ESRCH') return { state: 'gone' };
  if (code === 'EACCES' || code === 'EPERM') return { state: 'refused', code };
  return null;
}

/** Run one `/proc` read and classify its failure; a failure that is not one of the three states propagates. */
export async function readProcess<T>(read: () => Promise<T>): Promise<ProcessRead<T>> {
  try {
    return { state: 'read', value: await read() };
  } catch (error) {
    const failure = classifyReadFailure(error);
    if (failure === null) throw error;
    return failure;
  }
}

/** `readProcess` for a caller that may not await, such as a signal or exit handler. */
export function readProcessSync<T>(read: () => T): ProcessRead<T> {
  try {
    return { state: 'read', value: read() };
  } catch (error) {
    const failure = classifyReadFailure(error);
    if (failure === null) throw error;
    return failure;
  }
}

/** The descriptor numbers a process holds, as directory names. */
export function listProcessDescriptors(
  pid: number | string,
): Promise<ProcessRead<string[]>> {
  return readProcess(() => readdir(`/proc/${pid}/fd`));
}

/** What a descriptor is: `socket:[<inode>]`, a path, `pipe:[<inode>]`. */
export function readDescriptorTarget(
  pid: number | string,
  descriptor: string,
): Promise<ProcessRead<string>> {
  return readProcess(() => readlink(`/proc/${pid}/fd/${descriptor}`));
}

/** The file a descriptor refers to, followed through the kernel's own link. */
export function statDescriptor(
  pid: number | string,
  descriptor: string,
): Promise<ProcessRead<BigIntStats>> {
  return readProcess(() => stat(`/proc/${pid}/fd/${descriptor}`, { bigint: true }));
}

/** The kernel's own account of a descriptor: `flags`, `pos`, `ino`. */
export function readDescriptorInfo(
  pid: number | string,
  descriptor: string,
): Promise<ProcessRead<string>> {
  return readProcess(() => readFile(`/proc/${pid}/fdinfo/${descriptor}`, 'utf8'));
}

/** The access mode (`O_RDONLY` 0, `O_WRONLY` 1, `O_RDWR` 2) in an `fdinfo` record, or `null` when it names none. */
export function descriptorAccessMode(info: string): number | null {
  const flags = /^flags:\s*([0-7]+)$/m.exec(info)?.[1];
  return flags === undefined ? null : Number.parseInt(flags, 8) & 3;
}

/** The inode an `fdinfo` record states for its descriptor, or `null`. */
export function descriptorInfoInode(info: string): string | null {
  return /^ino:\s+(\d+)$/m.exec(info)?.[1] ?? null;
}
