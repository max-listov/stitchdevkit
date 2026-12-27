import type { Database } from 'bun:sqlite';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../canonical-json.ts';
import { CodedError } from '../coded-error.ts';

/** The SQL of one migration, inside the directory that names it. */
export const SQLITE_MIGRATION_FILE = 'migration.sql';

/** Which migrations a database has: their names, the bytes that ran and when. */
const LEDGER = 'devkit_migrations';

export const SqliteMigrateOutputSchema = z.strictObject({
  schema: z.literal('devkit-sqlite-migrate/v1'),
  database: z.string().min(1),
  applied: z.array(z.string().min(1)),
  /** How many migrations the database has after the run. */
  total: z.number().int().nonnegative(),
});
export type SqliteMigrateOutput = z.infer<typeof SqliteMigrateOutputSchema>;

export interface SqliteMigration {
  readonly name: string;
  readonly sql: string;
  readonly sha256: string;
}

/** The migrations of a directory (`<name>/migration.sql`), in the order of their names. */
export async function readSqliteMigrations(
  directory: string,
): Promise<readonly SqliteMigration[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const names = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  return await Promise.all(
    names.map(async (name) => {
      const bytes = await readFile(path.join(directory, name, SQLITE_MIGRATION_FILE));
      return { name, sql: bytes.toString('utf8'), sha256: sha256Hex(bytes) };
    }),
  );
}

const LedgerRowsSchema = z.array(z.object({ name: z.string(), sha256: z.string() }));

function appliedMigrations(database: Database): Map<string, string> {
  const known = database
    .query(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`)
    .get(LEDGER);
  if (known === null) return new Map();
  const rows = LedgerRowsSchema.parse(
    database.query(`SELECT name, sha256 FROM ${LEDGER}`).all(),
  );
  return new Map(rows.map((row) => [row.name, row.sha256]));
}

/**
 * The migrations a database does not have yet. One that ran and has other bytes now is refused:
 * the tables are then not the ones this source describes. A name the source does not hold is
 * left alone, because an earlier release reads the database of a later one after a rollback.
 */
export function pendingSqliteMigrations(
  database: Database,
  migrations: readonly SqliteMigration[],
): readonly SqliteMigration[] {
  const applied = appliedMigrations(database);
  for (const { name, sha256 } of migrations) {
    const ran = applied.get(name);
    if (ran !== undefined && ran !== sha256)
      throw new CodedError(
        'sqlite-migration-changed',
        `sqlite-migration-changed: ${name} ran as ${ran.slice(0, 12)} and is ${sha256.slice(0, 12)} now; put the change into a new migration`,
      );
  }
  return migrations.filter(({ name }) => !applied.has(name));
}

function brokenReferences(database: Database): number {
  return database.query('PRAGMA foreign_key_check').all().length;
}

/**
 * Applies every missing migration in one transaction and returns their names.
 *
 * One transaction for all of them, so whatever stops the run (a statement, a kill, a full disk)
 * leaves the database as it was and the release that serves goes on reading it. A script that
 * ends the transaction itself would take that away and is refused. References between tables are
 * judged once at the end, as SQLite requires of a script that rebuilds a table.
 */
export function applySqliteMigrations(
  database: Database,
  migrations: readonly SqliteMigration[],
  now: () => Date = () => new Date(),
): readonly string[] {
  database.run('PRAGMA foreign_keys = OFF');
  database.run('BEGIN IMMEDIATE');
  try {
    const pending = pendingSqliteMigrations(database, migrations);
    const broken = brokenReferences(database);
    database.run(
      `CREATE TABLE IF NOT EXISTS ${LEDGER} (name TEXT PRIMARY KEY NOT NULL, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL)`,
    );
    const record = database.query(
      `INSERT INTO ${LEDGER} (name, sha256, applied_at) VALUES (?, ?, ?)`,
    );
    for (const migration of pending) {
      assertLeavesTransaction(migration);
      try {
        database.run(migration.sql);
      } catch (error) {
        throw new CodedError(
          'sqlite-migration-failed',
          `sqlite-migration-failed: ${migration.name}: ${error instanceof Error ? error.message : String(error)}; the database is as it was`,
          { cause: error },
        );
      }
      record.run(migration.name, migration.sha256, now().toISOString());
    }
    if (brokenReferences(database) > broken)
      throw new CodedError(
        'sqlite-migration-breaks-references',
        `sqlite-migration-breaks-references: after ${pending.map(({ name }) => name).join(', ')} rows refer to rows that are not there; the database is as it was`,
      );
    database.run('COMMIT');
    return pending.map(({ name }) => name);
  } catch (error) {
    if (database.inTransaction) database.run('ROLLBACK');
    throw error;
  }
}

/** A comment, a string or a quoted name of SQL: nothing in it is a statement. */
const SQL_QUIET = /--[^\n]*|\/\*[\s\S]*?\*\/|'(?:[^']|'')*'|"(?:[^"]|"")*"/gu;

/**
 * Refuses a script that ends or undoes the transaction it runs in. The body of a trigger ends
 * with `END` too, so a bare `END` counts only outside a `BEGIN`.
 */
function assertLeavesTransaction({ name, sql }: SqliteMigration): void {
  let depth = 0;
  for (const statement of sql.replace(SQL_QUIET, ' ').split(';')) {
    const text = statement.trim();
    const opens = /^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/iu.test(text);
    if (opens) depth = 1;
    const word = /^(COMMIT|ROLLBACK|BEGIN|SAVEPOINT|RELEASE|END)\b/iu.exec(text)?.[1];
    if (word === undefined) continue;
    if (word.toUpperCase() === 'END' && depth === 1) {
      depth = 0;
      continue;
    }
    throw new CodedError(
      'sqlite-migration-owns-transaction',
      `sqlite-migration-owns-transaction: ${name} says ${word.toUpperCase()}, and every migration of a run is one transaction DevKit opens and closes; remove it`,
    );
  }
}
