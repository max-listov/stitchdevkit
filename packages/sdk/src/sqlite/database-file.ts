import type { Database } from 'bun:sqlite';
import { chown, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { CodedError } from '../coded-error.ts';
import { orNullWhenAbsent } from '../fs-presence.ts';
import { loadOnDemand } from '../load-on-demand.ts';

/** How long one connection waits for another one to finish its write. */
const BUSY_TIMEOUT_MS = 30_000;

async function sqlite(): Promise<typeof import('bun:sqlite')> {
  // load-on-demand: bun:sqlite is absent outside Bun, and only a command about SQLite needs it.
  return await loadOnDemand(() => import('bun:sqlite'));
}

async function withDatabase<T>(
  file: string,
  options: { readonly: true } | { create: boolean; readwrite: true },
  action: (database: Database) => T,
): Promise<T> {
  const { Database } = await sqlite();
  const database = new Database(file, { ...options, strict: true });
  try {
    database.run(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
    /* Read-only services under ProtectSystem=strict without PrivateTmp have no writable /tmp for SQLite temp B-trees. */
    database.run('PRAGMA temp_store = MEMORY');
    return action(database);
  } finally {
    database.close();
  }
}

/** Reads a database that may not be there yet: an absent one is read as an empty one. */
export async function readSqliteDatabase<T>(
  file: string,
  action: (database: Database) => T,
): Promise<T> {
  const present = (await orNullWhenAbsent(() => stat(file))) !== null;
  return present
    ? await withDatabase(file, { readonly: true }, action)
    : await withDatabase(':memory:', { create: true, readwrite: true }, action);
}

/**
 * Opens the database of an application to change it, and makes it on first use.
 *
 * The one who runs a migration is often root and the one who serves is not, so a file made here
 * belongs to whoever owns its directory. SQLite gives its side files (`-wal`, `-journal`) the
 * owner of the database by itself.
 */
export async function changeSqliteDatabase<T>(
  file: string,
  action: (database: Database) => T,
): Promise<T> {
  const directory = path.dirname(file);
  await mkdir(directory, { recursive: true });
  if ((await orNullWhenAbsent(() => stat(file))) === null) {
    await withDatabase(file, { create: true, readwrite: true }, (database) => {
      /* A write makes the file; an opened database without one leaves nothing on the disk. */
      database.run('PRAGMA user_version = 0');
    });
    const owner = await stat(directory);
    if (process.geteuid?.() === 0) await chown(file, owner.uid, owner.gid);
  }
  return await withDatabase(file, { create: false, readwrite: true }, action);
}

/**
 * Writes a whole copy of the database to `target` while the application goes on using it. The
 * copy of a database that is not there yet is an empty database, which is what a return to that
 * moment restores.
 */
export async function copySqliteDatabase(file: string, target: string): Promise<number> {
  if ((await orNullWhenAbsent(() => stat(target))) !== null)
    throw new CodedError(
      'sqlite-copy-exists',
      `sqlite-copy-exists: ${target} is there already, and a copy never replaces another`,
    );
  await mkdir(path.dirname(target), { recursive: true });
  try {
    await readSqliteDatabase(file, (database) => {
      database.query('VACUUM INTO ?').run(target);
    });
  } catch (error) {
    await rm(target, { force: true });
    throw error;
  }
  return (await stat(target)).size;
}

/** What is wrong with the database by its own check, or nothing. */
export async function sqliteDatabaseFaults(file: string): Promise<readonly string[]> {
  return await readSqliteDatabase(file, (database) =>
    database
      .query('PRAGMA quick_check')
      .values()
      .map(([line]) => String(line))
      .filter((line) => line !== 'ok'),
  );
}
