import path from 'node:path';
import { canonicalDigest } from '../../../src/canonical-json.ts';
import { CodedError } from '../../../src/coded-error.ts';
import {
  type CommandOutcome,
  type CommandSpec,
  commandText,
  declaredEnvironment,
  runFiniteCommand,
} from '../../../src/command.ts';
import type { ReleaseDatabaseMaintenanceContext } from '../contract/database-adapters.ts';

/**
 * What of a maintenance operation the PostgreSQL parts read. Narrower than the capability's
 * context, so every method still fits the capability while a test hands it only these.
 */
export type PostgresMaintenanceContext = Pick<
  ReleaseDatabaseMaintenanceContext,
  'sha' | 'releaseRoot' | 'stateRoot' | 'environment' | 'pendingMigrations'
>;

/** The one runner of a finite command, or a stand-in with its shape. */
export type PostgresCommandRunner = (spec: CommandSpec) => Promise<CommandOutcome>;

/** Where the database is and with which client programs it is reached. */
export interface PostgresConnectionDeclaration {
  /** The release environment variable that holds the `postgres://` connection URL. */
  connectionVariable: string;
  /** Absolute directory of `psql`, `pg_dump` and `pg_restore`; absent, PATH finds them. */
  binDirectory?: string;
  /** Replaces the SDK's command runner, for a test that stands in for the client programs. */
  run?: PostgresCommandRunner;
}

export type PostgresProgram = 'psql' | 'pg_dump' | 'pg_restore';

export interface PostgresResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface PostgresExecOptions {
  /** Another database of the same server; absent, the declared one. */
  database?: string;
  /** The server refuses every write of the session, whatever the SQL says. */
  readOnly?: boolean;
  stdin?: string;
  timeoutMs: number;
  maxOutputBytes?: number;
}

/** One declared database as the client programs reach it during one maintenance operation. */
export interface PostgresClient {
  /** The database name the connection URL names. */
  database: string;
  /** Digest of host, port, user, database and TLS mode: which database a backup was taken of. */
  identity: string;
  exec(
    program: PostgresProgram,
    args: readonly string[],
    options: PostgresExecOptions,
  ): Promise<PostgresResult>;
  /** A read-only query whose answer is one JSON value. */
  queryJson(sql: string, timeoutMs?: number): Promise<unknown>;
}

const QUERY_TIMEOUT_MS = 60_000;
const QUERY_OUTPUT_BYTES = 16 * 1024 * 1024;
const SSL_MODES = new Set([
  'disable',
  'allow',
  'prefer',
  'require',
  'verify-ca',
  'verify-full',
]);

/** The part of the URL that is wrong; the URL itself carries the password and is never repeated. */
function invalidConnection(part: string): CodedError<'postgres-connection-invalid'> {
  return new CodedError(
    'postgres-connection-invalid',
    `The PostgreSQL connection URL is invalid: ${part}`,
  );
}

/**
 * The libpq variables of a connection URL, so the password reaches a client program through its
 * environment and never through an argument another process can read. `PGPASSFILE` points at
 * nothing, so a password file of the account cannot answer for a URL that has no password.
 */
export function libpqTarget(connectionUrl: string): {
  variables: Record<string, string>;
  database: string;
  identity: string;
} {
  let url: URL;
  try {
    url = new URL(connectionUrl);
  } catch {
    throw invalidConnection('syntax');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:')
    throw invalidConnection('protocol');
  const host = url.searchParams.get('host') ?? decodeURIComponent(url.hostname);
  if (!host) throw invalidConnection('host');
  const user = decodeURIComponent(url.username);
  if (!user) throw invalidConnection('user');
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!database) throw invalidConnection('database');
  const sslmode = url.searchParams.get('sslmode');
  if (sslmode !== null && !SSL_MODES.has(sslmode)) throw invalidConnection('sslmode');
  const password = decodeURIComponent(url.password);
  const port = url.port || '5432';
  return {
    variables: {
      PGHOST: host,
      PGPORT: port,
      PGUSER: user,
      PGDATABASE: database,
      PGPASSFILE: '/dev/null',
      PGCONNECT_TIMEOUT: '10',
      PGCLIENTENCODING: 'UTF8',
      ...(password ? { PGPASSWORD: password } : {}),
      ...(sslmode ? { PGSSLMODE: sslmode } : {}),
    },
    database,
    identity: canonicalDigest({ host, port, user, database, sslmode }),
  };
}

/** The caller's environment without any libpq variable of its own: only the URL decides. */
function ambientWithoutLibpq(): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(Bun.env).filter(([name]) => !name.startsWith('PG')),
  );
}

export function assertConnectionDeclaration(declaration: PostgresConnectionDeclaration) {
  if (!declaration.connectionVariable.trim())
    throw new CodedError(
      'postgres-declaration-invalid',
      'PostgreSQL maintenance needs the name of its connection variable',
    );
  if (
    declaration.binDirectory !== undefined &&
    !path.isAbsolute(declaration.binDirectory)
  )
    throw new CodedError(
      'postgres-declaration-invalid',
      'PostgreSQL client directory must be absolute',
    );
}

export function postgresClient(
  context: Pick<ReleaseDatabaseMaintenanceContext, 'environment'>,
  declaration: PostgresConnectionDeclaration,
): PostgresClient {
  const url = context.environment[declaration.connectionVariable];
  if (!url)
    throw new CodedError(
      'postgres-connection-undeclared',
      `Release environment has no ${declaration.connectionVariable}`,
    );
  const target = libpqTarget(url);
  const run = declaration.run ?? runFiniteCommand;
  const program = (name: PostgresProgram) =>
    declaration.binDirectory ? path.join(declaration.binDirectory, name) : name;
  const exec: PostgresClient['exec'] = async (name, args, options) => {
    const outcome = await run({
      argv: [program(name), ...args],
      environment: declaredEnvironment({
        ...ambientWithoutLibpq(),
        ...target.variables,
        ...(options.database ? { PGDATABASE: options.database } : {}),
        ...(options.readOnly ? { PGOPTIONS: '-c default_transaction_read_only=on' } : {}),
      }),
      descendants: 'terminate-after-leader',
      output: { capture: { maxBytes: options.maxOutputBytes ?? QUERY_OUTPUT_BYTES } },
      ...(options.stdin === undefined
        ? {}
        : { stdin: new TextEncoder().encode(options.stdin) }),
      timeoutMs: options.timeoutMs,
    });
    return {
      exitCode: outcome.exitCode,
      stdout: commandText(outcome, 'stdout', { trim: false, invalid: 'replace' }),
      stderr: commandText(outcome, 'stderr', { trim: true, invalid: 'replace' }),
    };
  };
  return {
    database: target.database,
    identity: target.identity,
    exec,
    async queryJson(sql, timeoutMs = QUERY_TIMEOUT_MS) {
      const result = await exec(
        'psql',
        ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=1'],
        { readOnly: true, stdin: sql, timeoutMs },
      );
      requireSuccess(result, 'postgres-query-failed', 'psql refused the query');
      try {
        return JSON.parse(result.stdout.trim());
      } catch (cause) {
        throw new CodedError(
          'postgres-query-answer-invalid',
          'psql answered something that is not one JSON value',
          { cause },
        );
      }
    },
  };
}

/** A non-zero exit becomes the named refusal; the end of stderr is its operator text. */
export function requireSuccess(result: PostgresResult, code: string, message: string) {
  if (result.exitCode === 0) return;
  const how = result.exitCode === null ? 'was stopped' : `exited ${result.exitCode}`;
  throw new CodedError(code, `${message} (${how}): ${result.stderr.slice(-2000)}`);
}

/** A PostgreSQL identifier in double quotes, any quote inside it doubled. */
export function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** A PostgreSQL string literal, any quote inside it doubled. */
export function quoteLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}
