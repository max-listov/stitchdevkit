import { describe, expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { createPrismaMigrationAdapter } from '../src/adapters/prisma-migrations.ts';
import type { ReleaseDatabaseAdapter } from '../src/contract/database-adapters.ts';

/*
 * The SQL of a pending Prisma migration is admitted online only when no statement in it can lose
 * data or break the running release: the safe and unsafe statements here include those
 * `prisma migrate diff` 7.10.1 writes, multi-clause `ALTER TABLE` among them.
 */

const tempRoot = temporaryRoots();
const DEFAULT_SCHEMA = 'prisma/schema.prisma';

async function writeMigrationSql(
  root: string,
  migrationsRoot: string,
  migration: string,
  sql: string,
): Promise<void> {
  const directory = path.join(root, migrationsRoot, migration);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'migration.sql'), sql);
}

const assertPendingSafe = (
  adapter: ReleaseDatabaseAdapter,
  releaseRoot: string,
  migration: string,
) =>
  adapter.assertSafe(
    { releaseRoot, environment: {} },
    { ready: false, pending: [migration], details: migration },
  );

describe('createPrismaMigrationAdapter SQL safety scanning', () => {
  const safeCases: ReadonlyArray<readonly [string, string]> = [
    ['CREATE TABLE', 'CREATE TABLE "User" ("id" TEXT PRIMARY KEY, "email" TEXT);\n'],
    ['ADD COLUMN', 'ALTER TABLE "User" ADD COLUMN "displayName" TEXT;\n'],
    [
      'ALTER COLUMN SET DEFAULT followed by CREATE TYPE across semicolon',
      'ALTER TABLE "T" ALTER COLUMN "x" SET DEFAULT 1;\nCREATE TYPE "E" AS ENUM (\'a\');\n',
    ],
    [
      'ALTER COLUMN DROP NOT NULL and non-keyword column name',
      'ALTER TABLE "T" ALTER COLUMN "x" DROP NOT NULL;\nALTER TABLE "T" ADD COLUMN "truncated" BOOLEAN DEFAULT false;\n',
    ],
    /* Written by `prisma migrate diff` 7.10.1 for a new `@default` on a field named `type`. */
    [
      'a new default on a column named type, as Prisma 7 writes it',
      '-- AlterTable\nALTER TABLE "User" ALTER COLUMN "type" SET DEFAULT \'c\';\n',
    ],
    [
      'a new default on a bare column named type',
      'ALTER TABLE t ALTER COLUMN type SET DEFAULT 1;\n',
    ],
    /* Written by `prisma migrate diff` 7.10.1 for a renamed `@@index`. */
    [
      'an index rename, as Prisma 7 writes it',
      '-- RenameIndex\nALTER INDEX "User_email_idx" RENAME TO "user_email_renamed";\n',
    ],
    /* Written by `prisma migrate diff` 7.10.1: required columns that carry a default fill every row. */
    [
      'required columns added with defaults among other clauses, as Prisma 7 writes them',
      '-- AlterTable\nALTER TABLE "Answer" ADD COLUMN     "contentHtml" TEXT,\nADD COLUMN     "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,\nADD COLUMN     "status" "AnswerStatus" NOT NULL DEFAULT \'PENDING\';\n',
    ],
    [
      'a required autoincrement column, whose sequence is its default',
      'ALTER TABLE "Ticket" ADD COLUMN "number" SERIAL NOT NULL;\n',
    ],
    [
      'a required decimal with a default',
      'ALTER TABLE "Item" ADD COLUMN "price" DECIMAL(65,30) NOT NULL DEFAULT 0;\n',
    ],
    [
      'a new table with required columns',
      'CREATE TABLE "Note" (\n    "id" TEXT NOT NULL,\n    "body" TEXT NOT NULL,\n    CONSTRAINT "Note_pkey" PRIMARY KEY ("id")\n);\n',
    ],
    [
      'a check constraint naming NOT NULL',
      'ALTER TABLE "Note" ADD CONSTRAINT "body_present" CHECK ("body" IS NOT NULL);\n',
    ],
    /* Written by `prisma migrate diff` 7.10.1 for a new enum value: the old version never writes it. */
    ['a new enum value', 'ALTER TYPE "Role" ADD VALUE \'GUEST\';\n'],
    [
      'a view created or replaced',
      'CREATE OR REPLACE VIEW "ActiveUser" AS SELECT * FROM "User";\n',
    ],
  ];
  for (const [label, sql] of safeCases) {
    test(`admits safe SQL: ${label}`, async () => {
      const root = await tempRoot('prisma-safe-sql-');
      const migration = '20261207120000_safe_change';
      await writeMigrationSql(root, 'prisma/migrations', migration, sql);
      const adapter = createPrismaMigrationAdapter({ schema: DEFAULT_SCHEMA });
      await expect(assertPendingSafe(adapter, root, migration)).resolves.toEqual([
        { migration, basis: 'sql-scan', reason: null },
      ]);
    });
  }

  const unsafeCases: ReadonlyArray<readonly [string, string]> = [
    ['DROP TABLE', 'DROP TABLE "Legacy";\n'],
    ['DROP COLUMN', 'ALTER TABLE "User" DROP COLUMN "legacy";\n'],
    ['DROP SCHEMA', 'DROP SCHEMA "archive" CASCADE;\n'],
    ['DROP DATABASE', 'DROP DATABASE "legacy_app";\n'],
    ['TRUNCATE', 'TRUNCATE TABLE "AuditLog";\n'],
    ['ALTER COLUMN ... TYPE', 'ALTER TABLE "User" ALTER COLUMN "c" TYPE text;\n'],
    [
      'ALTER COLUMN ... SET DATA TYPE',
      'ALTER TABLE "User" ALTER COLUMN "c" SET DATA TYPE text;\n',
    ],
    [
      'multiline ALTER COLUMN ... SET DATA TYPE',
      'ALTER TABLE "User"\n  ALTER COLUMN "c"\n  SET DATA TYPE text\n  USING "c"::text;\n',
    ],
    ['lowercase destructive SQL', 'drop table if exists "temp_records";\n'],
    /* Written by `prisma migrate diff` 7.10.1: a field made required, beside a default on `type`. */
    [
      'a column made required among other clauses, as Prisma 7 writes it',
      '-- AlterTable\nALTER TABLE "User" ADD COLUMN     "fullName" TEXT,\nALTER COLUMN "type" SET DEFAULT \'b\',\nALTER COLUMN "email" SET NOT NULL;\n',
    ],
    [
      'a column type change among other clauses, as Prisma 7 writes it',
      '-- AlterTable\nALTER TABLE "User" ALTER COLUMN "type" SET DEFAULT \'b\',\nALTER COLUMN "age" SET DATA TYPE BIGINT;\n',
    ],
    ['SET NOT NULL alone', 'ALTER TABLE "User" ALTER COLUMN "email" SET NOT NULL;\n'],
    ['RENAME COLUMN', 'ALTER TABLE "User" RENAME COLUMN "name" TO "fullName";\n'],
    ['a table rename', 'ALTER TABLE "public"."User" RENAME TO "Person";\n'],
    /*
     * Written by `prisma migrate diff` 7.10.1, which warns above it: "Added the required column
     * `authorName` to the `Answer` table without a default value. This is not possible if the
     * table is not empty." The old version's inserts, which do not name it, are refused too.
     */
    [
      'a required column added without a default among other clauses, as Prisma 7 writes it',
      '-- AlterTable\nALTER TABLE "Answer" ADD COLUMN     "contentHtml" TEXT,\nADD COLUMN     "authorName" TEXT NOT NULL,\nADD COLUMN     "status" "AnswerStatus" NOT NULL DEFAULT \'PENDING\';\n',
    ],
    [
      'a required decimal added without a default',
      'ALTER TABLE "Item" ADD COLUMN IF NOT EXISTS "price" DECIMAL(65,30) NOT NULL;\n',
    ],
    [
      'a required column added without a default, as Prisma writes it for MySQL',
      'ALTER TABLE `User` ADD COLUMN `nickname` VARCHAR(191) NOT NULL;\n',
    ],
    /* Hand-written beside Prisma's own: the old version still writes the old label or name. */
    ['an enum value rename', "ALTER TYPE \"Role\" RENAME VALUE 'ADMIN' TO 'OWNER';\n"],
    ['an enum type rename', 'ALTER TYPE public."Role" RENAME TO "UserRole";\n'],
    /* The old version still reads the view. */
    ['DROP VIEW', 'DROP VIEW IF EXISTS "ActiveUser";\n'],
    ['DROP MATERIALIZED VIEW', 'drop materialized view "DailyTotals";\n'],
  ];
  for (const [label, sql] of unsafeCases) {
    test(`rejects unsafe SQL: ${label}`, async () => {
      const root = await tempRoot('prisma-unsafe-sql-');
      const migration = '20261207120000_destructive_change';
      await writeMigrationSql(root, 'prisma/migrations', migration, sql);
      const adapter = createPrismaMigrationAdapter({ schema: DEFAULT_SCHEMA });
      await expect(assertPendingSafe(adapter, root, migration)).rejects.toThrow(
        'requires a maintenance verdict',
      );
    });
  }
});
