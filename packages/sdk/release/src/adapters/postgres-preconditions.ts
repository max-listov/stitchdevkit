import { z } from 'zod';
import { CodedError } from '../../../src/coded-error.ts';
import {
  type PostgresClient,
  type PostgresMaintenanceContext,
  quoteLiteral,
} from './postgres-connection.ts';
import { unappliedPrismaMigrations } from './postgres-prisma-ledger.ts';

/**
 * A condition under which a pending migration would refuse inside its own transaction
 * (`RAISE EXCEPTION`), read before the first SQL of the window. Run one after another, such a
 * refusal arrives after the earlier migrations are applied and leaves the database half migrated
 * with its writers stopped; read ahead, it refuses the window while the database is untouched.
 * The SQL is the project's: the same predicate as the migration's guard, written against the
 * schema as it stands before the pending migrations.
 */
export interface PostgresMigrationPrecondition {
  /** Short code named in the result and in a refusal. */
  id: string;
  /** The pending migration whose refusal this reads ahead; a migration already applied skips it. */
  migration: string;
  /**
   * `data`: only the project's data can change the answer. `window`: running writers can still
   * settle it (work they hold, rows they finish), so it refuses only once they are stopped.
   */
  timing: 'data' | 'window';
  /** A read-only query returning the rows that would make the migration refuse; none is clear. */
  sql: string;
}

export interface PostgresPreconditionResult {
  id: string;
  migration: string;
  timing: PostgresMigrationPrecondition['timing'];
  /** `unknown`: the predicate did not run (an error, a timeout); it refuses like a violation. */
  outcome: 'clear' | 'violated' | 'unknown';
  refuses: boolean;
  count: number | null;
  /**
   * Up to five offending rows, for the operator's own terminal. They may carry personal data, so
   * a refusal names only the predicates and their counts.
   */
  sample: Record<string, unknown>[];
}

const PRECONDITIONS_TIMEOUT_MS = 10 * 60_000;
const BatteryRowSchema = z.strictObject({
  id: z.string(),
  count: z.number().int().nonnegative(),
  sample: z.array(z.record(z.string(), z.unknown())),
});

function assertPredicates(predicates: readonly PostgresMigrationPrecondition[]) {
  const ids = new Set<string>();
  for (const predicate of predicates) {
    if (!predicate.id.trim() || ids.has(predicate.id) || !predicate.sql.trim())
      throw new CodedError(
        'postgres-precondition-invalid',
        `Each precondition needs its own id and a query: ${predicate.id || '(no id)'}`,
      );
    ids.add(predicate.id);
  }
}

/**
 * One read-only session over one snapshot (`REPEATABLE READ READ ONLY`); each predicate behind
 * its own savepoint, so one that fails leaves the others answering.
 */
function batterySql(predicates: readonly PostgresMigrationPrecondition[]): string {
  const body = predicates.map((predicate, index) => {
    const query = predicate.sql.trim().replace(/;+$/, '');
    return `SAVEPOINT p${index};
WITH v AS (${query})
SELECT json_build_object('id', ${quoteLiteral(predicate.id)}, 'count', (SELECT count(*) FROM v),
  'sample', (SELECT coalesce(json_agg(to_jsonb(s)), '[]'::json) FROM (SELECT * FROM v LIMIT 5) s));
ROLLBACK TO SAVEPOINT p${index};`;
  });
  return [
    'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;',
    "SET LOCAL statement_timeout = '120s';",
    "SET LOCAL lock_timeout = '5s';",
    ...body,
    'ROLLBACK;',
  ].join('\n');
}

/**
 * The answer of every precondition whose migration is still pending: sealed for this window and
 * not recorded as finished by the migration ledger. `writers` is the state the window is in;
 * with writers running, a violated `window` predicate is reported and does not refuse.
 */
export async function readPostgresPreconditions(
  context: Pick<PostgresMaintenanceContext, 'pendingMigrations'>,
  client: PostgresClient,
  predicates: readonly PostgresMigrationPrecondition[],
  writers: 'running' | 'stopped',
): Promise<{ results: PostgresPreconditionResult[]; stderr: string }> {
  assertPredicates(predicates);
  const pending = new Set(
    await unappliedPrismaMigrations(client, context.pendingMigrations),
  );
  const applicable = predicates.filter((predicate) => pending.has(predicate.migration));
  if (applicable.length === 0) return { results: [], stderr: '' };
  const answer = await client.exec(
    'psql',
    ['-X', '-q', '-A', '-t', '-v', 'ON_ERROR_STOP=0'],
    {
      readOnly: true,
      stdin: batterySql(applicable),
      timeoutMs: PRECONDITIONS_TIMEOUT_MS,
    },
  );
  // With ON_ERROR_STOP off a failed predicate is a line of stderr; a non-zero exit is no session.
  if (answer.exitCode !== 0)
    throw new CodedError(
      'postgres-preconditions-unavailable',
      `The preconditions could not be read (exit ${answer.exitCode}): ${answer.stderr.slice(-2000)}`,
    );
  const rows = new Map<string, z.infer<typeof BatteryRowSchema>>(
    answer.stdout
      .split('\n')
      .filter((line) => line.startsWith('{'))
      .map((line) => BatteryRowSchema.parse(JSON.parse(line)))
      .map((row) => [row.id, row]),
  );
  const results = applicable.map((predicate): PostgresPreconditionResult => {
    const row = rows.get(predicate.id);
    const outcome = !row ? 'unknown' : row.count === 0 ? 'clear' : 'violated';
    return {
      id: predicate.id,
      migration: predicate.migration,
      timing: predicate.timing,
      outcome,
      refuses:
        outcome === 'unknown' ||
        (outcome === 'violated' &&
          (predicate.timing === 'data' || writers === 'stopped')),
      count: row ? row.count : null,
      sample: row ? row.sample : [],
    };
  });
  return { results, stderr: answer.stderr };
}

/** Refuse the window before its first SQL when any applicable precondition refuses. */
export async function assertPostgresPreconditions(
  context: Pick<PostgresMaintenanceContext, 'pendingMigrations'>,
  client: PostgresClient,
  predicates: readonly PostgresMigrationPrecondition[],
  writers: 'running' | 'stopped',
): Promise<PostgresPreconditionResult[]> {
  const { results, stderr } = await readPostgresPreconditions(
    context,
    client,
    predicates,
    writers,
  );
  const refused = results.filter((result) => result.refuses);
  if (refused.length > 0)
    throw new CodedError(
      'postgres-migration-preconditions-refused',
      `The pending migrations would refuse inside the window; no SQL was run: ${refused
        .map(
          (result) =>
            `${result.id} (${result.migration}): ${
              result.outcome === 'unknown' ? 'did not run' : `${result.count} row(s)`
            }`,
        )
        .join('; ')}`,
      stderr ? { cause: new Error(stderr.slice(-2000)) } : undefined,
    );
  return results;
}
