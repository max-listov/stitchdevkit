import { randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import path from 'node:path';
import { createManagedFileBoundary } from 'stitchkit/files';
import type { z } from 'zod';
import { mkdirExactMode } from '../../../src/index.ts';
import { pruneCursorFiles } from './cursor-files.ts';
import type { HostAppsReadOptions } from './read-options.ts';

/**
 * How long a cursor lives and how many the directory may hold. These are the only things
 * that differ between the stores that share this module.
 */
export interface CursorRetention {
  /** From issue to `expiresAt`. */
  ttlMs: number;
  /** How long after expiry the file stays, so a late reader is told "expired", not "unknown". */
  tombstoneMs: number;
  maximumFiles: number;
}

/**
 * How often deleting dead cursors is allowed to interrupt answering reads.
 *
 * Deletion is bookkeeping: nothing a caller asks for depends on it having
 * happened this second, and a cursor kept a minute past its tombstone answers
 * exactly as it did the minute before. Doing it on every issue made the cost of
 * one read proportional to how many cursors the node had ever handed out.
 */
export const CURSOR_PRUNE_INTERVAL_MS = 60_000;

/**
 * The most cursors that may be issued between two prunes.
 *
 * The interval alone would let a burst of readers push the directory
 * arbitrarily far past the cap before the clock came round, so the overshoot is
 * bounded by this count instead of by whatever the burst happened to be. The cap
 * is hygiene, not safety, so the bound is stated rather than enforced to the file.
 */
export const MAX_CURSOR_ISSUES_BETWEEN_PRUNES = 256;

export const MAX_CURSOR_FILES = 10_000;

const MAX_CURSOR_BYTES = 32_768;

export type CursorRead<State> =
  | { status: 'ok'; state: State }
  | { status: 'expired' }
  | { status: 'unavailable' };

type StoredState = { schema: string; issuedAt: string; expiresAt: string };

/**
 * A durable directory of opaque cursors: one `<prefix>_<random>.json` file per cursor,
 * written once and never rewritten, read back through a schema.
 *
 * The state a store holds, the token it hands out and its retention are the caller's; the
 * file form (`JSON` and a newline), the symlink and hard-link refusals, the expiry answer
 * and the deletion of dead files are this module's, so a fix to any of them reaches every
 * store at once.
 */
export function createCursorStore<State extends StoredState>(input: {
  directory: string;
  /** The token's leading word, which also names the files this store owns. */
  prefix: string;
  tokenSchema: z.ZodType<string>;
  stateSchema: z.ZodType<State>;
  /** The `schema` literal a state carries. */
  stateSchemaName: State['schema'];
  retention: CursorRetention;
  /** Names the store in the message of a file it could not delete. */
  label: string;
  now: () => Date;
  pruneIntervalMs?: number;
}) {
  const directory = path.resolve(input.directory);
  const namePattern = new RegExp(`^${input.prefix}_[A-Za-z0-9_-]{32,96}\\.json$`);
  const pruneIntervalMs = input.pruneIntervalMs ?? CURSOR_PRUNE_INTERVAL_MS;
  let prunedAtMs: number | null = null;
  let issuedSincePrune = 0;

  const cursorFile = (cursor: string) => `${input.tokenSchema.parse(cursor)}.json`;

  async function openDirectory(create: boolean) {
    if (create) await mkdirExactMode(directory, { mode: 0o750, recursive: true });
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink())
      throw new Error('Cursor directory must be an owned directory');
    return createManagedFileBoundary({
      root: directory,
      maxReadBytes: MAX_CURSOR_BYTES,
      maxWriteBytes: MAX_CURSOR_BYTES,
    });
  }

  /**
   * Run the bookkeeping pass when it is due, and not once per read.
   *
   * Every read may ask, and only an issued cursor counts towards the burst bound. Asking
   * on every read is what keeps a node whose readers all poll quietly from never deleting
   * anything: nothing is being created there, but cursors still reach the end of their
   * life by the clock alone. Such a node pays one pass a minute until the pass has
   * nothing left to delete, and a pass over an emptied directory costs one `readdir`.
   */
  async function pruneWhenDue(at: Date, minted: boolean): Promise<void> {
    if (minted) issuedSincePrune += 1;
    const nowMs = at.getTime();
    const due =
      prunedAtMs === null ||
      nowMs - prunedAtMs >= pruneIntervalMs ||
      issuedSincePrune >= MAX_CURSOR_ISSUES_BETWEEN_PRUNES;
    if (!due) return;
    prunedAtMs = nowMs;
    issuedSincePrune = 0;
    await pruneCursorFiles({
      directory,
      namePattern,
      nowMs,
      lifetimeMs: input.retention.ttlMs,
      tombstoneMs: input.retention.tombstoneMs,
      maximumFiles: input.retention.maximumFiles,
      label: input.label,
    });
  }

  async function read(
    cursor: string,
    options: HostAppsReadOptions = {},
  ): Promise<CursorRead<State>> {
    options.signal?.throwIfAborted();
    if (!input.tokenSchema.safeParse(cursor).success) return { status: 'unavailable' };
    try {
      const boundary = await openDirectory(false);
      const file = await boundary.read(cursorFile(cursor), {
        rejectSymlinks: true,
        singleLink: true,
        stable: true,
        signal: options.signal,
      });
      const parsed = input.stateSchema.safeParse(
        JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(file.bytes)),
      );
      if (!parsed.success) return { status: 'unavailable' };
      return Date.parse(parsed.data.expiresAt) <= input.now().getTime()
        ? { status: 'expired' }
        : { status: 'ok', state: parsed.data };
    } catch {
      options.signal?.throwIfAborted();
      return { status: 'unavailable' };
    }
  }

  async function issue(
    state: Omit<State, 'schema' | 'issuedAt' | 'expiresAt'>,
    options: HostAppsReadOptions & { at?: Date } = {},
  ): Promise<string> {
    options.signal?.throwIfAborted();
    const at = options.at ?? input.now();
    const value = input.stateSchema.parse({
      schema: input.stateSchemaName,
      ...state,
      issuedAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + input.retention.ttlMs).toISOString(),
    });
    const token = input.tokenSchema.parse(
      `${input.prefix}_${randomBytes(32).toString('base64url')}`,
    );
    const boundary = await openDirectory(true);
    await boundary.write(
      cursorFile(token),
      new TextEncoder().encode(`${JSON.stringify(value)}\n`),
      { replace: false, durable: true, signal: options.signal },
    );
    await pruneWhenDue(at, true);
    return token;
  }

  return {
    read,
    issue,
    /** For a read that issued nothing: the clock alone still ends cursors' lives. */
    pruneWhenDue: (at: Date) => pruneWhenDue(at, false),
  };
}
