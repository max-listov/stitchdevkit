import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { CodedError } from '../../../src/coded-error.ts';
import { lstatOrNull } from '../../../src/fs-presence.ts';
import type { PostgresClient } from './postgres-connection.ts';

/**
 * The migrations as Prisma keeps them: one directory per migration under `directory` (relative to
 * the release root) holding `migration.sql`, and the `_prisma_migrations` table recording each
 * applied one with the SHA-256 of that file.
 */
export interface PrismaMigrationsDeclaration {
  directory: string;
}

/** The ledger table; the schema digest leaves it out, because restored history is not schema. */
export const PRISMA_LEDGER_TABLE = '_prisma_migrations';

const LedgerRowsSchema = z.array(
  z.strictObject({
    name: z.string(),
    checksum: z.string(),
    finished: z.boolean(),
    rolledBack: z.boolean(),
  }),
);
type LedgerRow = z.infer<typeof LedgerRowsSchema>[number];

/** A migration directory name: one path segment, nothing a path could climb out with. */
const MIGRATION_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export function assertPrismaMigrationsDeclaration(
  declaration: PrismaMigrationsDeclaration,
) {
  const normalized = path.normalize(declaration.directory);
  if (
    !declaration.directory.trim() ||
    path.isAbsolute(declaration.directory) ||
    normalized === '..' ||
    normalized.startsWith(`..${path.sep}`)
  )
    throw new CodedError(
      'postgres-declaration-invalid',
      'The migrations directory is a path inside the release root',
    );
}

/** Every row of the ledger, or `null` when the database has none: then nothing is applied. */
async function readLedger(client: PostgresClient): Promise<LedgerRow[] | null> {
  const present = z
    .boolean()
    .parse(
      await client.queryJson(
        `SELECT to_json(to_regclass('"${PRISMA_LEDGER_TABLE}"') IS NOT NULL)`,
      ),
    );
  if (!present) return null;
  return LedgerRowsSchema.parse(
    await client.queryJson(`SELECT coalesce(json_agg(json_build_object(
        'name', migration_name, 'checksum', checksum,
        'finished', finished_at IS NOT NULL, 'rolledBack', rolled_back_at IS NOT NULL)), '[]'::json)
      FROM "${PRISMA_LEDGER_TABLE}"`),
  );
}

function liveRows(rows: readonly LedgerRow[], name: string): LedgerRow[] {
  return rows.filter((row) => row.name === name && !row.rolledBack);
}

/**
 * The sealed migrations the ledger does not record as finished. A window entered again after its
 * SQL ran carries every sealed migration, and a predicate of an applied one reads a schema that
 * migration already changed.
 */
export async function unappliedPrismaMigrations(
  client: PostgresClient,
  sealed: readonly string[],
): Promise<string[]> {
  if (sealed.length === 0) return [];
  const rows = await readLedger(client);
  if (rows === null) return [...sealed];
  return sealed.filter((name) => !liveRows(rows, name).some((row) => row.finished));
}

/** The bytes of each sealed migration in the release tree, refused unless a plain file. */
export async function readPrismaMigrationSources(
  releaseRoot: string,
  declaration: PrismaMigrationsDeclaration,
  sealed: readonly string[],
): Promise<Map<string, Uint8Array>> {
  const sources = new Map<string, Uint8Array>();
  for (const name of sealed) {
    const directory = path.join(releaseRoot, declaration.directory, name);
    const file = path.join(directory, 'migration.sql');
    const [folder, sql] = MIGRATION_NAME.test(name)
      ? await Promise.all([lstatOrNull(directory), lstatOrNull(file)])
      : [null, null];
    if (!folder?.isDirectory() || !sql?.isFile())
      throw new CodedError(
        'postgres-migration-source-invalid',
        `Migration ${name} has no plain migration.sql in the release tree`,
      );
    sources.set(name, await readFile(file));
  }
  return sources;
}

/** Each sealed migration has exactly one finished row whose checksum is its file in the release. */
export async function assertPrismaMigrationsApplied(
  client: PostgresClient,
  sources: ReadonlyMap<string, Uint8Array>,
): Promise<string[]> {
  const rows = await readLedger(client);
  const names: string[] = [];
  for (const [name, sql] of sources) {
    const own = liveRows(rows ?? [], name);
    const reason =
      rows === null
        ? 'the database has no migration ledger'
        : own.some((row) => !row.finished)
          ? 'it is recorded as started and not finished'
          : own.length !== 1
            ? `it is recorded ${own.length} times`
            : own[0]?.checksum !== sha256Hex(sql)
              ? 'it was applied from other bytes than the release tree holds'
              : null;
    if (reason)
      throw new CodedError(
        'postgres-recovery-migration-history-mismatch',
        `Migration ${name} is not applied exactly once from these bytes: ${reason}`,
      );
    names.push(name);
  }
  return names;
}
