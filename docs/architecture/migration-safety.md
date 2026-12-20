---
title: Migration safety
description: Exact-byte compatibility admission, online/maintenance strategy and fail-closed recovery.
type: architecture
status: active
created: 2026-08-09
updated: 2026-12-20 17:40 +04:00
---

# Migration safety

The command migration adapter checks every pending migration before the database changes. For
Prisma projects, use `createPrismaMigrationAdapter` from `stitchdevkit/release/adapters` instead of
repeating `createCommandMigrationAdapter` boilerplate: pass
`{ schema, migrationsRoot?, cwd?, config?, databaseUrlEnv?, unsafeSqlPattern?, maintenanceVerdicts?, compatibilityVerdicts?, squashedMigrations? }`
with all path fields relative to the repository/release root. DevKit derives `migrationsRoot`
(`<dirname(schema)>/migrations`), runs `bun x --no-install prisma migrate status`, resolves
`--schema` (and optional `--config`) relative to the effective working directory, fails closed on
failed/diverged/missing sections (extracting pending IDs strictly from the unapplied block),
injects `DATABASE_URL` fail-closed when `databaseUrlEnv` is set, and applies
`DEFAULT_PRISMA_UNSAFE_SQL_PATTERN`, or the project's own `unsafeSqlPattern` in its place (matching
`DROP` of a table, column, schema, database or view, `TRUNCATE`, a type change
`ALTER COLUMN <name> [SET DATA] TYPE`, a column made required `ALTER COLUMN <name> SET NOT NULL`, a
required column added without a default `ADD COLUMN [IF NOT EXISTS] <name> … NOT NULL` with no
`DEFAULT`, `GENERATED` or `SERIAL` in its own definition, and a rename `RENAME COLUMN`,
`ALTER TABLE <name> RENAME TO` or `ALTER TYPE <name> RENAME`; the keyword must follow the column's own
name, so a column named `type` with a new default and an `ALTER INDEX ... RENAME TO` are not
matched). A migration the pattern refuses that is safe for its data is admitted by a verdict bound to
its SHA-256, not by weakening the pattern. When `squashedMigrations` is declared (either on
`createPrismaMigrationAdapter` or via `prisma({ squashedMigrations })` in `defineApp`), the adapter
admits Prisma's diverged-history output only when a valid common migration is present, no
failed/modified/drifted/error status appears, and the database-only (`not found locally`) set
matches `squashedMigrations` exactly — any extra or missing name still fails closed with the exact
mismatch. Ordinary pending databases without squashed rows and up-to-date databases (where Prisma
exits 0 without listing database-only history) continue to work normally; migration IDs follow the
adapter's `^[0-9]{14}_[A-Za-z0-9_-]+$` format and may not overlap `maintenanceVerdicts` or
`compatibilityVerdicts`. Before deployment, `devkit explain` exposes the sorted list under
`migrations.squashedMigrations` (included in `explain --diff` and `assertReleasePlan`), and
`devkit check` prints the declared list after verifying none of those directories still exist under
`migrationsRoot` (`squashed-migrations-exist-locally`). When `cwd` is omitted, `inspect` automatically discovers a Prisma 7
workspace package directory strictly below `releaseRoot` holding `node_modules/.bin/prisma`, a
Prisma 7 config file (`prisma7.config.*`, `prisma.config.*`, `.config/prisma*`, or directory index
forms), or (when `config` is explicit) an owning `package.json`, verifying `realpath` containment
inside `releaseRoot`; pass `cwd: '.'` to explicitly pin execution to the release root and disable
auto-discovery. A legacy consumer
that has not declared `compatibilityVerdicts` keeps the previous contract: destructive SQL requires a
checksum-bound `maintenanceVerdict`, pattern-clean SQL gets `sql-scan`, and the lifecycle stays
legacy. These grounds permit execution but do not claim compatibility of the old runtime.

The new mode is switched on additively by the very presence of `compatibilityVerdicts`. In it every pending
migration must have an exact name, a lowercase SHA-256, a reason and a classification:
`online-compatible` or `maintenance-required`. A change of the bytes invalidates the verdict. An old
destructive `maintenanceVerdict` in this mode unambiguously means `maintenance-required`;
the absence of a destructive regex match does not turn into proof of online compatibility.

The exact pending inventory, fingerprint, normalized safety evidence, effective strategy and declared
maintenance process scope form the `databaseTransition` candidate evidence. Rehearse/deploy
inspects production again and refuses on drift. A fully `online-compatible` set takes the
ordinary path; at least one `maintenance-required` migration selects maintenance.

The maintenance capability is consumer-owned and does not assume nginx, PM2 or a particular backup tool.
It declares a process inventory and idempotent `inspect`, `enter`, `quiesce`, `backup`,
`verifyBackup`, `recoverBeforeMutation`, `exit`. DevKit owns the order:

```text
admit the processes to stop (read only; production still serves)
→ enter + readback
→ quiesce every declared DB process + readback
→ create/verify SHA-identified backup
→ prove the quiescence (again after a restore point)
→ mark migration-started
→ migrate + inspect
→ disruptive target activation + protected runtime verification
→ exit maintenance + readback
→ public verification + verified runtime-manifest publication
```

All DB-dependent processes must be part of the sealed component plan; otherwise the release refuses before
the maintenance mutation. The other processes are not quiesced and keep their binding. Maintenance never
claims zero downtime: process activation and availability evidence use the disruptive
policy, and durable maintenance evidence separately measures the full verified maintenance interval.

Before `migration-started` an error triggers the consumer-owned restoration of the exact initial inspection;
success is recorded as `restored-before-mutation`. After the boundary an unknown outcome does not start the
old code and does not lift maintenance: the evidence becomes `manual-required`. A lost migrate
response does not lead to a repeated apply: the retry first inspects the DB, accepts an already completed
set or requires explicit recovery. The backup must be idempotent per release SHA, so a retry
does not create a second logical backup.

## Verification phases

`pre-activation` checks the candidate before the switch. `post-activation` checks the internal
runtime: active SHA, output identity, supervisor health, database and the ordinary local probes while
the external surface is closed. `public` checks ordinary user access after a verified
exit. The phase is declared explicitly; the URL is not used to guess the scope. All probe factories
accept the shared `ReleaseProbePhaseSchema`.

```ts
probes: [
  createJsonProbe({
    id: 'runtime-ready',
    url: deployment.localReadinessUrl,
    expectedStatus: 200,
    releasePath: 'release',
    equals: { status: 'ready' },
    phase: 'post-activation',
  }),
  createJsonProbe({
    id: 'public-ready',
    dependsOn: ['runtime-ready'],
    url: deployment.publicHealthUrl,
    expectedStatus: 200,
    releasePath: 'release',
    equals: { status: 'ready' },
    phase: 'public',
  }),
]
```

Public probes may depend on successfully completed `post-activation` probes and on each other.
A reverse dependency, an unknown id and a cycle are forbidden. The internal phase does not run a public probe;
the public phase uses the evidence already obtained from the internal checks. Plan selection, retries,
capability admission and the checks of HTTP body, SHA, assets, headers and authorization remain mandatory.
The standard deployment planner includes all transitive probe prerequisites in a selective plan without
expanding the set of build components. An incomplete explicitly passed plan is rejected at admission before
maintenance and database mutation. When calling `planComponentRelease` separately, pass
`probeDefinitions: project.probes` to get the same dependency closure.
Maintenance gets no bypass header, and HTTP 503 does not turn into an acceptable public success.
Legacy/online declarations keep their previous phases; new `public` probes run after the internal
checks in these modes too. For maintenance the consumer moves external HTTP/browser/CORS probes to
`public`, leaving loopback readiness, MCP and socket checks in `post-activation`.

In `<stateRoot>/runtime/database-maintenance/<sha>.json` the optional `verification` binds the exact SHA,
`protectedAt` and the public result `pending`/`passed`/`failed`, `checkedAt`, `failure`. A missing
field of historical evidence stays missing. `exited` confirms that the surface was lifted,
and public success is confirmed separately. The full verification report and the active manifest
are published after both checks. The `public-probes` operation measures the public phase separately.
After a fresh verification the parent attempt rereads the canonical maintenance record:
the terminal attempt and lifecycle receipt reflect the latest public verdict, including a refusal
of the child check. Success of a previous check does not replace this result.

A protected failure after mutation leaves maintenance on and requires explicit recovery with the retained
backup. An exit failure does not run public probes. A public failure after exit keeps the actual
`exited` and `verification.public.status: failed`; the release attempt stays unsuccessful. A repeated apply
or an automatic code rollback is not performed. The owner fixes the cause and runs the standard
runner command `verify` for the active generation with an already confirmed `exited`; it checks the runtime and the public surface again,
updates the durable evidence and only then reconciles the manifest. A check without a phase bypass cannot
declare success while the surface is closed.
The `manual-required` state is recovered by a separate command described below, and it does not admit
an ordinary `verify` in place of confirming the DB after mutation.

Why the release stopped at `recovery: 'manual-required'` is named by the attempt and the command result in the field
`recoveryReasons`, from a closed list: `recovery-policy-manual` (the policy itself requires a manual decision),
`database-changes-block-rollback` (after DB changes the policy forbids a code rollback), `rollback-incomplete`,
`initial-restoration-failed`, `candidate-not-started-stop-incomplete`, `activation-unfinished`,
`runtime-published-finalisation-failed`, `runtime-publication-unknown`, `content-partially-applied` and three
`database-maintenance-*` (`exited-unverified`, `left-open`, `evidence-unavailable`). Each requires its own
action, so the reason is a type, not text; `recoverySteps` stays text for a human. An attempt of an older
engine is read without reasons.

The attempt, lifecycle receipt and command result carry strategy, transition, safety, backup,
maintenance operations, interruption and recovery. Historical attempts/receipts are read through
defaults without invented compatibility evidence. An empty pending set and a sealed no-DB impact are not
counted as a DB mutation.

Before the first SQL mutation PM2 quiescence requires a closed resource forest and a full census
of the inherited cgroup v2 subtree. A frozen foreign baseline is not extended on a repeated capture.
A late detached writer, including an adopted orphan, leaves `recoveryAllowed: false`: neither SQL nor
the automatic recovery of the previous program is performed. A successful zero point is recorded by an
owner-bound resource closure in the quiescence checkpoint. On a stop failure the proven closures
are written to `processQuiescenceFailure.resourceClosures` before `recoverBeforeMutation`. The subsequent
readback reconciles them with the owning activation and the absence of the old resources; new processes
created by recovery after the proven zero point do not invalidate the earlier closure.

## Pre-mutation recovery

For maintenance that failed before the migration began (`mutationStartedAt: null`, no `migration-start` operation), the database
is untouched. If its own restoration (the `recoverBeforeMutation` capability) has not proved itself — for example,
the exit from maintenance met a predecessor that was still starting — the record stays `manual-required` and holds
the following releases just as a refusal after mutation does. The same command `recover-database-maintenance --sha <failed sha>
--attempt <failed attempt> [--serving-sha <predecessor>]` proves for such a record that the database is untouched
(the adapter sees as pending exactly the migrations for which maintenance was opened), that the attempt is a failed
`maintenance` of this release without applied migrations, and that the node serves its predecessor (without `--serving-sha` the command
takes the release the node serves); a record whose predecessor resources are not proven released
(`processQuiescenceFailure.recoveryAllowed: false`) is not closed this way. Then the command calls the
idempotent `recoverBeforeMutation` once more, requires an inspection equal to the one taken before maintenance, and writes the record as
the release itself would have written it: `recovered`, `restored-before-mutation`. `--dry-run` checks and writes nothing.
The attempt of such a refusal is not marked `mutationPossible`, and a refusal that left the record open keeps its
own reason rather than the text of the release's external error.

## Post-mutation recovery

`manual-required` means an unknown or unsuccessful result after the DB change began.
This state does not prove that migrations were applied and does not permit an ordinary `exit`. It blocks
a new release even with an empty pending set or `databaseImpact: false`. The operator fixes the runtime
and uses a separate command for the specific serving generation and the original failed attempt:

```bash
bun scripts/release/deploy.ts recover-database-maintenance --sha <serving-sha> --attempt <failed-attempt-uuid>
```

The deploy boundary builds a runner with the installed SDK and the current project declaration, delivers
it to the execution node and reads the durable receipt. The native runner supports the same command.
The public API for a call on the execution node:

```ts
const receipt = await recoverDatabaseMaintenance({
  project,
  sha: servingSha,
  attemptId: failedAttemptId,
  nodeContext,
});
```

The API itself takes the same kernel `.deploy.lock` as an ordinary release; the transport does not take a second
lock. Release admission first resolves the node authority and the issued `runtimeRoot`, then
checks the maintenance state of that directory before candidate, SQL and activation; rootless projects
use the same guard. The current SHA is checked again under the lock and at the verification boundaries. The command does not call
migrate, seed, backup creation, quiesce, process activation or restart. It accepts only an
already activated generation with retained metadata and process activation evidence. If the
target SHA is not being served or its activation evidence is missing, recovery refuses;
the command does not imitate a completed activation.

The consumer declares an additional read-only method `database.maintenance.verifyRecovery`:

```ts
async verifyRecovery(context, backup) {
  await retainedBackups.verifyIntegrityAndRestore(context, backup);
  const expected = await targetSchema.fromImmutableRelease(context.releaseRoot);
  const actual = await liveDatabase.inspectSchema(context.environment);
  return {
    backup,
    appliedMigrations: actual.appliedMaintenanceMigrations,
    expectedSchemaDigest: expected.digest,
    schemaDigest: actual.digest,
  };
}
```

The example names provider-owned operations, not built-in DevKit functions. The provider must
authenticate the retained backup, including availability and integrity of the payload and a verified
restore proof, and check the DB identity, the applied migration set and the schema that the immutable
release expects. The real schema and the expected schema are hashed in the same canonical way;
DevKit requires the two digests to match. `appliedMigrations` contains exactly the migrations of this
maintenance generation, without foreign names or repeats. Migrations from earlier DB history are not part of this
set. The provider does not change working data and does not compare current data with the backup taken before SQL:
after migration and resumed traffic such data naturally differ. The restore rehearsal
runs in an isolated temporary destination, never in the working DB.

`verifyBackup` remains the check before SQL. It may require stopped writers and agreement
with the DB before mutation, so recovery does not use it as a fallback. A missing `verifyRecovery`
gives an explicit refusal. The engine additionally checks the ready/pending DB status, the exact migration safety
checksums through the database adapter, and the sealed maintenance transition. The recovery source binds the SHA,
the failed attempt UUID and the raw digests of the original maintenance, attempt, metadata and rehearsal files.
The canonical rehearsal checksum must match the candidate digest of the original failed attempt.
A symlink, a missing document, corruption or a foreign generation does not get success.

## The default PostgreSQL implementation

A project on PostgreSQL with Prisma migrations does not write the database half of the capability
itself. `createPostgresMaintenance` (`stitchdevkit/release/adapters`, `release/src/adapters/postgres-*.ts`)
supplies `backup`, `verifyBackup` and `verifyRecovery` with the capability's signatures, and the
executor of the project's migration preconditions. The maintenance surface, the process supervisor,
`inspect`, `enter`, `quiesce`, `recoverBeforeMutation` and `exit` stay the project's: projects stop
different processes in different ways, and a surface may be a marker file or an HTTP hook.

```ts
const postgres = createPostgresMaintenance({
  connectionVariable: 'DATABASE_URL',
  binDirectory: '<absolute directory of psql, pg_dump and pg_restore>', // optional: PATH otherwise
  backupDirectory: (context) => path.join(context.stateRoot, '<project-chosen directory>'),
  prismaMigrations: { directory: '<migrations directory, relative to the release root>' },
  requiredTableData: ['public.<table>'], // optional
  scratchTemplate: '<prepared IS_TEMPLATE database>', // optional: defaults to template0
});

maintenance: {
  ...projectSurfaceAndSupervisor,
  backup: postgres.backup,
  async verifyBackup(context, backup) {
    await postgres.verifyBackup(context, backup);
    await postgres.assertPreconditions(context, PRECONDITIONS, 'stopped');
  },
  verifyRecovery: postgres.verifyRecovery,
  retainBackups: postgres.retainBackups,
  async recoverBeforeMutation(context, previous) {
    await restoreSurfaceAndProcesses(context, previous);
    await postgres.discardBackup(context);
  },
}
```

- **Connection.** The URL is read from the release environment under the declared name and handed
  to the client programs as libpq variables, so the password is never an argument. Ambient `PG*`
  variables are dropped and `PGPASSFILE` points at nothing: only the URL decides the database. A
  missing variable is `postgres-connection-undeclared`; a malformed URL is
  `postgres-connection-invalid`, naming the part and never the URL.
- **Backup.** A custom-format `pg_dump` into `<backupDirectory>/<sha>.dump`, created `0600` before
  `pg_dump` writes into it, in a `0700` directory, under a partial name renamed into place. A record
  `<sha>.dump.json` written after the rename publishes it with its size, SHA-256 and a digest of the
  database identity (host, port, user, database, TLS mode). The evidence is `{ id: sha, digest:
  sha256 }`. A retry with a published record returns the same evidence without a second dump; a retry
  against another database is `postgres-backup-database-changed`. A failed or empty dump publishes
  nothing (`postgres-backup-dump-failed`, `postgres-backup-empty`). A backup that waited through a
  window whose writers ran again misses what they wrote: the project calls `discardBackup` in
  `recoverBeforeMutation`, and the next window dumps again.
- **Retention.** `retainBackups`, declared on the capability, removes the backups no rollback
  reaches once a release whose window exited is verified, so a project writes no cleanup of its own
  over `backupDirectory`. The release names what stays (`packages/sdk/release/DATABASE_MAINTENANCE.md`,
  section "Backup retention"): the release itself, its production predecessor, and every release
  whose window is not closed: at most the dumps of those two releases, and that of an open window.
  For every other `<sha>.dump.json` record of this database the adapter removes
  `<sha>.dump`, then the record, so a removal that stops halfway leaves a record the next release
  finds again. It never touches a dump without its record (one a window is writing or was
  interrupted writing), a `.partial` file, a backup whose record names another database (another
  environment sharing the directory), or any name it does not write itself (a project's daily
  backups, a `.sha256` of its own); a record it cannot read stays and is reported. A backup that
  cannot be removed is a failure in the report, the pass goes on, and the release says it and
  stays green. A keep list without the release it runs for is `postgres-backup-retention-invalid`;
  a declaration with `retainedDump` and no `backupDirectory` keeps its backups itself, and
  `retainBackups` refuses with `postgres-declaration-invalid`.
- **`verifyBackup`.** The evidence must name this release (`postgres-backup-foreign-release`) and the
  published record (`postgres-backup-evidence-mismatch`), the record this database
  (`postgres-backup-database-changed`), and the file must still hold the recorded bytes
  (`postgres-backup-digest-mismatch`, `postgres-backup-missing`). Then `pg_restore --list` must read
  the whole table of contents (`postgres-backup-unreadable`) and list at least one entry
  (`postgres-backup-empty`), and every `requiredTableData` must appear as `TABLE DATA <schema> <table>`
  (`postgres-backup-table-data-missing`).
- **`verifyRecovery`.** The backup is authenticated as above, without reading the database. Each
  sealed migration must have a plain `migration.sql` in the release tree
  (`postgres-migration-source-invalid`) and exactly one finished, not rolled back
  `_prisma_migrations` row whose checksum is the SHA-256 of that file
  (`postgres-recovery-migration-history-mismatch`). The expected schema is made, not described: the
  backup is restored into a scratch database (`CREATE DATABASE … TEMPLATE <scratchTemplate>` on the
  same server, `template0` by default, a name of this invocation alone) and each migration file is
  applied there as one `psql -c` message, as Prisma sends one file. Before invoking `pg_restore`,
  the adapter reads `pg_restore --list` and omits only `COMMENT - EXTENSION` TOC entries through a
  private `--use-list` file when any are present, keeping `EXTENSION` entries and every user
  `COMMENT` (`TABLE`, `COLUMN`, `FUNCTION`, `SCHEMA`) intact. Both schemas are digested from
  `pg_dump --schema-only --no-owner --no-acl --no-tablespaces` without the ledger table, comment
  lines and the per-run `\restrict` lines; unequal digests, or a live schema that moved during the
  proof, are `postgres-recovery-schema-mismatch`. The scratch database is dropped whatever happened:
  cleanup blocks new connections (`ALLOW_CONNECTIONS false`), terminates only own-role client
  sessions, runs `DROP DATABASE IF EXISTS` without `WITH (FORCE)` so PostgreSQL itself cancels
  transient superuser `autovacuum` workers for a non-superuser owner, and retries with bounded
  backoff on transient active-session or termination-permission refusals; a scratch database that
  still cannot be dropped is said (`postgres-recovery-scratch-left`, combined in an
  `AggregateError` with any preceding proof failure). The declared
  database receives only reads and `pg_dump`; the connection role needs `CREATEDB` for the scratch
  database and never needs `SUPERUSER`. Databases that carry untrusted extensions (such as
  `pgvector`) prepare one `IS_TEMPLATE` database on the server with the same extensions installed
  by a superuser (in the same schemas, with no extra extensions that would diverge the schema
  digest) and pass its name in `scratchTemplate`: `CREATE EXTENSION IF NOT EXISTS` succeeds on the
  preinstalled extension, `COMMENT - EXTENSION` is omitted so non-ownership does not fail the
  restore, and any missing untrusted extension still fails closed.
  A project that keeps its own backup format (encrypted, with more than one database) declares
  `retainedDump(context, backup)` instead of `backupDirectory`: it authenticates its own evidence and
  answers the absolute path of the plain custom-format dump, and the proof runs from there; `backup`
  and `verifyBackup` of this adapter then refuse with `postgres-declaration-invalid`.
- **Preconditions.** The project passes its predicates: `{ id, migration, timing, sql }`, where `sql`
  returns the rows that would make `migration` refuse. Those of migrations still pending — sealed
  for the window and not finished in `_prisma_migrations` — run in one `REPEATABLE READ READ ONLY`
  session under `default_transaction_read_only`, each behind its own savepoint. A predicate with rows
  refuses; one that did not run refuses as `unknown`; a `window` predicate refuses only once the
  writers are stopped. `assertPreconditions` throws `postgres-migration-preconditions-refused` naming
  predicates and counts; the up to five sample rows of each stay in the answer of
  `readPreconditions`, for the operator's terminal, because they may carry personal data.

Recovery closes the public maintenance surface, checks the running inventory and runs one
shared verifier: output identity, exact process bindings, health, DB, protected probes and a fresh
interval of runtime logs. Then it checks schema/backup again, calls the capability exit and
confirms the inactive surface, runs ordinary public probes, checks DB/source once more,
reconciles the active runtime manifest and publishes the recovery receipt. A public failure closes the surface
again; a closing error is kept together with the original cause. Processes are not restarted in the meantime.
Without full success the receipt does not lift the ban on the next release.

Terminal receipts are stored separately in
`<stateRoot>/runtime/database-maintenance-recovery/receipts/<recoveryId>.json`.
They contain `verified`/`failed`, the exact source, backup/schema proof, maintenance observations,
fresh verification and a canonical digest. The original failed attempt, lifecycle receipt,
maintenance record and release metadata are not rewritten. A small pointer `<sha>.json` points
to the verified receipt; a fresh ordinary `verify` updates only its verification projection.
The reader checks the receipt and source digests again before deriving an effective `exited`
with `recovery: verified-after-mutation`. The original file keeps honestly saying manual-required.

Before publishing the verified receipt the engine saves the exact bytes of the compact release metadata
in `<stateRoot>/runtime/database-maintenance-recovery/sources/<sha>/<metadataDigest>.json`.
When the standard GC deletes a build, the reader takes this snapshot, checking its raw digest against the receipt, and in the same
pass GC deletes the release's maintenance record together with the pointer, receipt and snapshot if the maintenance
has ended (`exited`, or `manual-required` closed by a verified recovery): admission reads every record of the root, and
the record of a departed release no longer holds anything. With the last record of a release go all receipts of its
recoveries, failed ones too, its pointer and its snapshot; the predecessor's snapshot stays as long as a receipt
of a remaining record names it. A record whose end is not proven (the snapshot did not match the receipt,
the recovery is not verified) stays, and admission still refuses it. For the serving SHA and for an existing release directory
the original `.release.json` is mandatory: the snapshot does not hide an incomplete or damaged live generation.
Attempt, maintenance and rehearsal stay original; the build and the DB content are not copied.

A pending pointer from an interrupted recovery does not permit a new release. A repeated explicit command
creates a new recoveryId, runs the checks again and does not repeat SQL. A receipt created before a
crash between archive and pointer remains a separate proof; the absence of a verified pointer
does not turn into success. Recovery does not attribute to the whole period since the original failure
a continuous downtime: the interruption in the new receipt measures the observed recovery boundary,
starting before the public surface closes, including the first DB check, and ending with the confirmed exit.

Completed maintenance journals of other SHAs are read for conflict admission through the shared
journal envelope. Historical process proofs stay opaque data: they do not
become v2 execution authority and are not rewritten. For an immutable recovered archive
the receipt checksum, pointer, source digests, backup, migrations and
verification SHA are still checked; the archived activation payload does not serve as permission to restart either.
An unfinished record without a verified recovery receipt and a selected current SHA require the
strict execution contract. An old active proof does not allow continuing SQL or a restart.
