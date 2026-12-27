import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { failureDescriptions } from '../release/src/terminal/failure-text.ts';
import { CodedError } from './coded-error.ts';
import { statOrNull } from './fs-presence.ts';
import {
  changeSqliteDatabase,
  copySqliteDatabase,
  sqliteDatabaseFaults,
} from './sqlite/database-file.ts';
import {
  applySqliteMigrations,
  readSqliteMigrations,
  type SqliteMigrateOutput,
  SqliteMigrateOutputSchema,
} from './sqlite/migrations.ts';

/** The variable an application of one SQLite file reads its address from. */
export const SQLITE_DATABASE_ENV = 'DATABASE_PATH';

/** Where the release asks a restore point to be written. */
const RESTORE_POINT_ENV = 'DEVKIT_RESTORE_POINT';

export const SqlitePrepareOutputSchema = z.strictObject({
  schema: z.literal('devkit-sqlite-prepare/v1'),
  database: z.string().min(1),
  /** The migrations applied now; empty when the application makes its own tables. */
  applied: z.array(z.string()),
});

export const SqliteCopyOutputSchema = z.strictObject({
  schema: z.literal('devkit-sqlite-copy/v1'),
  database: z.string().min(1),
  copy: z.string().min(1),
  bytes: z.number().int().positive(),
});

export const SqliteCheckOutputSchema = z.strictObject({
  schema: z.literal('devkit-sqlite-check/v1'),
  database: z.string().min(1),
  faults: z.array(z.string()),
});

export const DevkitSqliteOutputSchema = z.union([
  SqliteMigrateOutputSchema,
  SqliteCopyOutputSchema,
  SqliteCheckOutputSchema,
  SqlitePrepareOutputSchema,
]);

export const SQLITE_USAGE = [
  'Usage: devkit sqlite <migrate|prepare|copy|check> [--database <file> | --env <NAME>] [--json]',
  '',
  'The one SQLite file of an application: its tables, a copy of it, and whether it is whole.',
  '',
  '  migrate --dir <dir>   Apply the migrations the file does not have (<dir>/<name>/migration.sql, by name), all in one transaction.',
  '  prepare [--dir <dir>] What a stand does before its roles start: makes the folder of the file, kept out of Git, and applies the migrations.',
  '  copy [--to <file>]    Write a whole copy while the application goes on using the file (default: $DEVKIT_RESTORE_POINT).',
  '  check                 Ask SQLite whether the file is whole.',
  '',
  'Options:',
  '  --database <file>     The file (default: the value of the variable --env names).',
  `  --env <NAME>          The variable that holds the file (default: ${SQLITE_DATABASE_ENV}).`,
  '  --json                Emit structured JSON output.',
  '  -h, --help            Show this help text.',
].join('\n');

interface SqliteCliInput {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

class SqliteUsageError extends Error {}

function readArguments(args: readonly string[]) {
  try {
    return parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        dir: { type: 'string' },
        to: { type: 'string' },
        database: { type: 'string' },
        env: { type: 'string', default: SQLITE_DATABASE_ENV },
        json: { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
      },
    });
  } catch (error) {
    throw new SqliteUsageError(error instanceof Error ? error.message : String(error));
  }
}

type SqliteOutput = z.infer<typeof DevkitSqliteOutputSchema>;

/**
 * Makes the folder of a stand's file. A folder made here holds a `.gitignore` that names all of it,
 * so the data of a checkout is never committed; one that was there keeps its own rules.
 */
async function makeIgnoredDirectory(directory: string): Promise<void> {
  if ((await statOrNull(directory)) !== null) return;
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, '.gitignore'), '*\n');
}

async function migrate(
  database: string,
  directory: string,
): Promise<SqliteMigrateOutput> {
  const migrations = await readSqliteMigrations(directory);
  const applied = await changeSqliteDatabase(database, (open) =>
    applySqliteMigrations(open, migrations),
  );
  return {
    schema: 'devkit-sqlite-migrate/v1',
    database,
    applied: [...applied],
    total: migrations.length,
  };
}

async function runVerb(
  { positionals, values }: ReturnType<typeof readArguments>,
  { cwd, env }: SqliteCliInput,
): Promise<SqliteOutput> {
  const [verb, ...extra] = positionals;
  if (extra.length > 0) throw new SqliteUsageError(`unexpected "${extra.join(' ')}"`);
  const named = values.database ?? env[values.env];
  if (named === undefined || named === '')
    throw new CodedError(
      'sqlite-database-unnamed',
      `sqlite-database-unnamed: ${values.env} holds no path, and --database names none`,
    );
  const database = path.resolve(cwd, named);
  if (verb === 'migrate') {
    if (values.dir === undefined) throw new SqliteUsageError('migrate needs --dir <dir>');
    return await migrate(database, path.resolve(cwd, values.dir));
  }
  if (verb === 'prepare') {
    await makeIgnoredDirectory(path.dirname(database));
    const { applied } =
      values.dir === undefined
        ? { applied: [] }
        : await migrate(database, path.resolve(cwd, values.dir));
    return { schema: 'devkit-sqlite-prepare/v1', database, applied };
  }
  if (verb === 'copy') {
    const to = values.to ?? env[RESTORE_POINT_ENV];
    if (to === undefined || to === '')
      throw new SqliteUsageError(`copy needs --to <file> or ${RESTORE_POINT_ENV}`);
    const copy = path.resolve(cwd, to);
    const bytes = await copySqliteDatabase(database, copy);
    return { schema: 'devkit-sqlite-copy/v1', database, copy, bytes };
  }
  if (verb === 'check')
    return {
      schema: 'devkit-sqlite-check/v1',
      database,
      faults: [...(await sqliteDatabaseFaults(database))],
    };
  throw new SqliteUsageError(`unknown sqlite subcommand "${String(verb)}"`);
}

function describe(output: SqliteOutput): string {
  if (output.schema === 'devkit-sqlite-prepare/v1')
    return output.applied.length === 0
      ? `✓ ${output.database} is ready`
      : `✓ ${output.database}: applied ${output.applied.join(', ')}`;
  if ('applied' in output)
    return output.applied.length === 0
      ? `✓ ${output.database} has all ${output.total} migrations`
      : `✓ ${output.database}: applied ${output.applied.join(', ')}`;
  if ('copy' in output) return `✓ ${output.copy} (${output.bytes} bytes)`;
  return output.faults.length === 0
    ? `✓ ${output.database} is whole`
    : `✗ ${output.database} is damaged:\n${output.faults.join('\n')}`;
}

/** Run `devkit sqlite` and return the process exit code. */
export async function runSqliteCli(
  args: readonly string[],
  options: SqliteCliInput & {
    readonly stdout: (line: string) => void;
    readonly stderr: (line: string) => void;
  },
): Promise<number> {
  try {
    const parsed = readArguments(args);
    if (parsed.values.help || parsed.positionals.length === 0) {
      options.stdout(SQLITE_USAGE);
      return 0;
    }
    const output = await runVerb(parsed, options);
    options.stdout(
      parsed.values.json ? JSON.stringify(output, null, 2) : describe(output),
    );
    return 'faults' in output && output.faults.length > 0 ? 1 : 0;
  } catch (error) {
    if (error instanceof SqliteUsageError) {
      options.stderr(`${error.message}\n${SQLITE_USAGE}`);
      return 2;
    }
    options.stderr(
      [...failureDescriptions(error, Number.POSITIVE_INFINITY)].join('\n  caused by: '),
    );
    return 1;
  }
}
