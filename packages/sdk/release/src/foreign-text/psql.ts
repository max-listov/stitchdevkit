/*
 * What `psql` prints on stderr when `DROP DATABASE` cannot complete because another session or
 * background worker is still attached to the database.
 *
 * PostgreSQL reports `55006` / `is being accessed by other users` while another session holds the
 * database, and `permission denied to terminate process` when backend termination encounters a
 * superuser worker such as `autovacuum` under a non-superuser role. This is the only place that
 * classifies that stderr text.
 */

const TRANSIENT_DROP_DATABASE_REFUSAL =
  /is being accessed by other users|permission denied to terminate process|\b55006\b/i;

/** Whether `psql` stderr on `DROP DATABASE` names a transient active-session or termination refusal. */
export function classifyPsqlDropDatabaseStderr(
  stderr: string,
): 'transient-busy' | 'other' {
  return TRANSIENT_DROP_DATABASE_REFUSAL.test(stderr) ? 'transient-busy' : 'other';
}
