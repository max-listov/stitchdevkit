import path from 'node:path';
import { z } from 'zod';
import { readSqliteDatabase } from '../../../src/sqlite/database-file.ts';
import {
  pendingSqliteMigrations,
  readSqliteMigrations,
  SQLITE_MIGRATION_FILE,
} from '../../../src/sqlite/migrations.ts';
import { Sha256HexSchema } from '../../../src/wire-primitives.ts';
import type {
  ReleaseDatabaseAdapter,
  ReleaseDatabaseInspectionContext,
} from '../contract/database-adapters.ts';
import { CanonicalRelativePosixPathSchema } from '../contract/paths.ts';
import { EnvironmentNameSchema } from '../contract/primitives.ts';
import { createJudgedMigrationAdapter } from './command-migrations.ts';
import { DEFAULT_PRISMA_UNSAFE_SQL_PATTERN } from './prisma-migrations.ts';

/** A migration a person read and admits although its SQL takes something away. */
export const ReviewedMigrationSchema = z.strictObject({
  migration: z.string().min(1),
  sha256: Sha256HexSchema,
  reason: z.string().min(1),
});

const SqliteMigrationAdapterInputSchema = z.strictObject({
  /** The migrations, relative to the release root; absent when the application applies its own. */
  migrationsRoot: CanonicalRelativePosixPathSchema.optional(),
  /** The variable that holds the path of the file. */
  databasePathEnv: EnvironmentNameSchema,
  unsafeSqlPattern: z.string().min(1).default(DEFAULT_PRISMA_UNSAFE_SQL_PATTERN),
  reviewed: z.array(ReviewedMigrationSchema).default([]),
});

function databaseFile(context: ReleaseDatabaseInspectionContext, name: string): string {
  const file = context.environment[name];
  if (file === undefined || file === '')
    throw new Error(`sqlite-database-unnamed: the release holds no path in ${name}`);
  return path.resolve(context.releaseRoot, file);
}

/**
 * The database of an application that keeps its data in one SQLite file. The file is read in
 * this process, read-only; the SQL of a pending migration is judged as any other migration's is.
 */
export function createSqliteMigrationAdapter(
  input: z.input<typeof SqliteMigrationAdapterInputSchema>,
): ReleaseDatabaseAdapter {
  const { migrationsRoot, databasePathEnv, unsafeSqlPattern, reviewed } =
    SqliteMigrationAdapterInputSchema.parse(input);
  if (migrationsRoot === undefined)
    return {
      id: 'sqlite',
      safetyPolicy: () => null,
      assertSafe: () => Promise.resolve([]),
      inspect: (context) =>
        Promise.resolve({
          ready: true,
          pending: [],
          details: `${databaseFile(context, databasePathEnv)}: the application applies its own tables`,
        }),
    };
  return createJudgedMigrationAdapter(
    {
      id: 'sqlite',
      migrationsRoot,
      migrationFile: SQLITE_MIGRATION_FILE,
      unsafeSqlPattern,
      maintenanceVerdicts: reviewed,
    },
    async (context) => {
      const file = databaseFile(context, databasePathEnv);
      const migrations = await readSqliteMigrations(
        path.join(context.releaseRoot, migrationsRoot),
      );
      const pending = await readSqliteDatabase(file, (database) =>
        pendingSqliteMigrations(database, migrations).map(({ name }) => name),
      );
      return {
        ready: pending.length === 0,
        pending,
        details: `${file}: ${migrations.length - pending.length} of ${migrations.length} migrations applied`,
      };
    },
  );
}
