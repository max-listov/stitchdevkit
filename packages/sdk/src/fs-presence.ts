import type { Dirent, Stats } from 'node:fs';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { lstat, readdir, readFile, readlink, stat } from 'node:fs/promises';

/*
 * What a filesystem read says about a path, in three states that nothing may merge.
 *
 * `absent` is the one answer the kernel gives when nothing is there: `ENOENT`. Everything
 * else — `EACCES`, `EIO`, `EISDIR`, `ELOOP`, and `ENOTDIR` (a parent that is a file is a
 * damaged layout, not an empty slot) — is `unavailable`: the question was not answered, so
 * the caller neither knows that the thing is missing nor that it is empty. A reader that turns
 * `unavailable` into `null`, `[]`, `0` or a default decides a safety or data question on a
 * guess: a guard reads "no receipt" and drops itself, a sweep reads "no owner" and deletes a
 * live directory, a registry reads "empty" and the next write erases its history.
 *
 * Which of the two forms to use is the caller's decision, and both are here so the decision
 * is stated at the call site:
 *  - `presenceOf` returns the three states; the caller reports `unavailable` with its cause
 *    (a status output, a refusal that names the unreadable path).
 *  - `orNullWhenAbsent` is the throwing form: `null` for `absent`, the original error for
 *    `unavailable`. The reader that decides a protected question uses it so a damaged
 *    path stops the caller instead of passing for an empty one.
 */

/** One read: the value, nothing there, or a read that could not be answered (with its cause). */
export type Presence<T> =
  | { readonly status: 'absent' }
  | { readonly status: 'ok'; readonly value: T }
  | { readonly status: 'unavailable'; readonly cause: unknown };

/** Whether a filesystem failure says the path is not there, as opposed to unreadable. */
export function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}

/** Run one filesystem read and classify its outcome; nothing is thrown. */
export async function presenceOf<T>(read: () => Promise<T>): Promise<Presence<T>> {
  try {
    return { status: 'ok', value: await read() };
  } catch (cause) {
    return isMissing(cause) ? { status: 'absent' } : { status: 'unavailable', cause };
  }
}

/**
 * `presenceOf` for a caller that may not await: an exit or signal handler can do nothing but
 * synchronous work, and still has to tell "nothing there" from "could not be read".
 */
export function presenceOfSync<T>(read: () => T): Presence<T> {
  try {
    return { status: 'ok', value: read() };
  } catch (cause) {
    return isMissing(cause) ? { status: 'absent' } : { status: 'unavailable', cause };
  }
}

/**
 * The result of a read, or `null` when nothing is there. A failure that is not absence
 * propagates unchanged: "unreadable" is never "no file".
 */
export async function orNullWhenAbsent<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

/** Synchronous reads preserve the same ENOENT-only absence contract. */
export function orNullWhenAbsentSync<T>(read: () => T): T | null {
  try {
    return read();
  } catch (error) {
    if (isMissing(error)) return null;
    throw error;
  }
}

export function readTextOrNullSync(file: string): string | null {
  return orNullWhenAbsentSync(() => readFileSync(file, 'utf8'));
}

export function statOrNull(target: string): Promise<Stats | null> {
  return orNullWhenAbsent(() => stat(target));
}

export function readdirOrNull(directory: string): Promise<string[] | null> {
  return orNullWhenAbsent(() => readdir(directory));
}

export function readdirOrEmptySync(directory: string): string[] {
  return orNullWhenAbsentSync(() => readdirSync(directory)) ?? [];
}

/**
 * The handler of a best-effort removal. Absence is what the removal wanted, so it is silent;
 * any other failure leaves the thing in place, which a person debugging a full disk needs to
 * know, so it is logged under `what` with its cause. The removal itself never fails the caller.
 */
export function ignoreMissing(what: string): (error: unknown) => void {
  return (error) => {
    if (!isMissing(error)) console.error(`${what} could not be removed`, error);
  };
}

/** The text of a file, or `null` when nothing is there; an unreadable file raises its own error. */
export function readTextOrNull(file: string): Promise<string | null> {
  return orNullWhenAbsent(() => readFile(file, 'utf8'));
}

/**
 * The target of a symbolic link, or `null` when the path is not there or is not a link
 * (`EINVAL`: something is there and names no target). Any other failure raises.
 */
export async function readlinkOrNull(link: string): Promise<string | null> {
  try {
    return await readlink(link);
  } catch (error) {
    if (isMissing(error)) return null;
    if (error instanceof Error && 'code' in error && error.code === 'EINVAL') return null;
    throw error;
  }
}

/** The entry names of a directory; a directory that is not there has none, one that cannot be read raises. */
export async function readdirOrEmpty(directory: string): Promise<string[]> {
  return (await orNullWhenAbsent(() => readdir(directory))) ?? [];
}

/** `readdirOrEmpty` with entry types. */
export function readDirentsOrNull(
  directory: string,
  options: { recursive?: boolean } = {},
): Promise<Dirent[] | null> {
  return orNullWhenAbsent(() => readdir(directory, { ...options, withFileTypes: true }));
}

export async function readDirentsOrEmpty(
  directory: string,
  options: { recursive?: boolean } = {},
): Promise<Dirent[]> {
  return (await readDirentsOrNull(directory, options)) ?? [];
}

/** The metadata of a path without following a final link, or `null` when nothing is there. */
export function lstatOrNull(target: string) {
  return orNullWhenAbsent(() => lstat(target));
}

/**
 * `lstatOrNull` answered on the calling thread. Bun hands every asynchronous filesystem call to a
 * worker of its pool and back: measured on Linux, a stand's anchored presence check (lstat,
 * realpath, open, 217 calls for 28 stands) cost 21.6 ms of a core asynchronously and 1.4 ms
 * synchronously. A path read many times on every request takes the metadata this way; the event
 * loop waits for one local `lstat`, which is less than the handoff it saves.
 */
export function lstatOrNullSync(target: string): Stats | null {
  return orNullWhenAbsentSync(() => lstatSync(target));
}
