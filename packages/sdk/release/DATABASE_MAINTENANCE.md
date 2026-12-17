# Stopping processes and recovering database maintenance

`database.maintenance` declares the full set of database-dependent processes and the product's
operations: `inspect`, `enter`, `quiesce`, `backup`, `verifyBackup`,
`recoverBeforeMutation`, `exit`. A check after SQL needs a separate
`verifyRecovery`. DevKit owns the order, admission and durable evidence; the product
owns the maintenance surface, supervisor commands and the backup/SQL format.

Every step of the window is named (`measureStageOperation`): `process-admission`, `maintenance-enter`,
`process-stop`, `backup`, `verify-backup`, `quiescence-proof`, `restore-point`, `maintenance-exit`, and
between them come the migration command and the activation steps; a window that fails before the migration is closed by the step
`recover-before-mutation`, and the steps after it are no longer in downtime, while a window resumed after the migration
first proves the stop (`quiescence-proof`). The engine's step names are written as they are; a name
the product gave its own step is redacted as a secret, the same way in the journal and in the stage accounting. A step is written to the stage journal at its start and end,
the operator sees it in the terminal while the window is open, and the window record carries `startedAt` and `observedAt`
of every operation. The product names its own substeps: the context of each operation carries
`context.step(id, action)` (`verify-backup/restore`, `verify-backup/fingerprint`).

What only reads runs before `enter`, while the service still answers: the candidate's bindings,
supervisor identity, rows and snapshots, authentication of predecessor bindings, policies and
stop-timeout (the supervisor's `admitMaintenance`). An admission refusal opens no window: there is
no new window record (the `recovered` record of a previous attempt carries it as `failure`),
recovery is not called, there is no downtime, and the release leaves no window that would wait for
an operator. A `planned` record found by a release may have been left between the write and the
entry; the window behind it may be open, so its processes are admitted inside the window, where a
refusal is recovered. `enter` does not restart the processes under the supervisor: admission read
their pid and instance before the entry, and a restarted row refuses inside the window. The stop
proof is checked before any data change (after the backup check) and once more before the migration,
only if a restore point was taken between them. A release with a window is measured by the cold
release budget plus the measured data work of the window (the backup, its check, migrations); the
engine's own time in the window stays in the SLO verdict.

## Backup retention

A window takes a backup on every release with migrations, and a backup is needed only while a
rollback can use it. A capability that declares `retainBackups(context, { keep })` is called once
the release whose window exited has passed verification (`retainDatabaseMaintenanceBackups`,
`release/src/engine/database-maintenance-backup-retention.ts`, after `verifyRelease` in
`release/src/engine/run/activation-stages.ts`). `keep` names the releases whose backups stay:

- the release that just activated: its backup is the database before its SQL, which is what rolling
  it back to its predecessor restores;
- its production predecessor, `previousSha` of its metadata (the release that served when it was
  prepared, the target of the automatic rollback and of `devkit rollback` without a SHA): its
  backup is what one rollback further needs;
- every release whose window record is not `exited` or `recovered` — open, left for an operator, or
  unreadable — because that window may still need its backup.

Every other backup the capability published goes. The pass never fails the release: a backup that
could not be removed, a pass that threw, or a report that is not one is a `⚠ database backup
retention` line of the release output, and the result — `kept`, `removed`, and each `failures`
entry with its cause — is recorded on the window as `backupRetention`. A capability without
`retainBackups` keeps every backup, as before; `createPostgresMaintenance` supplies one
(`docs/architecture/migration-safety.md`).

## Isolated capability check

`stitchdevkit/release/artifacts` gives a consumer test
`prepareDatabaseMaintenance`, `migrateRelease`, `readDatabaseMaintenanceEvidence`,
`readPrivateRuntimeEnvironment`, `ReleaseOptionsSchema` and the types
`ReleaseOptions`/`DatabaseMaintenanceEvidence`/`PrivateRuntimeEnvironment`.
Prepare and the reader are the same functions the production engine calls. The migration
entry calls the production stage, computing safety through `database.adapter`;
it cannot be handed a sealed transition or an activation attempt.

The test builds `defineReleaseProject` with **separate temporary** repository/runtime
roots, an environment file (a regular file with mode `0600`, otherwise the entry refuses with
`Production environment must have mode 0600: …`), a database and its own maintenance capability. All callbacks
must work only with these resources: a temporary runtime root does not isolate a
callback that has closed over a production URL, supervisor or path. These are executable operations,
not a dry-run. Use an ordinary synthetic supervisor without a live host supervisor callback;
a capability check does not prove host resource quiescence or a full deploy.

```ts
import {
  migrateRelease,
  readDatabaseMaintenanceEvidence,
  ReleaseOptionsSchema,
} from 'stitchdevkit/release/artifacts';

// project holds only isolated inputs and consumer-owned callbacks.
const options = ReleaseOptionsSchema.parse({ command: 'verify', sha, project });
await migrateRelease(options);
const evidence = await readDatabaseMaintenanceEvidence(options);
```

`command: 'verify'` here is only an options field for a separate stage: a call to
`migrateRelease` **executes SQL** if safety and maintenance admit it.
This entry does not start activation/current switch, node discovery or a full run
and does not create a release-verified receipt.

For the refusal path, the consumer's `verifyBackup` checks its backup/guard and
throws an error. The engine itself calls `recoverBeforeMutation`, compares
`inspect` with the initial one and rethrows the original error. After the catch the test
reads the durable evidence: `recovered`, `restored-before-mutation`,
`mutationStartedAt: null`. A recovery error or a differing inspection gives
`manual-required` and `AggregateError`. The adapter's `assertSafe` runs before entering
maintenance; there is no separate migration guard after `verifyBackup`.

A positive `prepareDatabaseMaintenance({options, pendingMigrations,
compatibility})` reaches only `backup-verified` and leaves the surface active and
the writers stopped. Pending/compatibility in this low-level entry is set by the test;
it does not check SQL safety and does not prove an SQL refusal. For a destructive control
`migrateRelease(options)` is used: the same SQL must run in a separate
temporary database with a passing guard and keep schema/data/history intact with a refusing one.
After the test the consumer removes the temporary resources and stops the temporary
processes in `finally`; a successful prepare does not close the window automatically.

`migrateRelease` reads the private file once, as a release does in its first runtime stage;
`prepareDatabaseMaintenance` takes that snapshot in the field `privateEnvironment` (it is read by
`readPrivateRuntimeEnvironment(options.project.environmentFile)`).
How one snapshot reaches every runtime stage of a release: `docs/architecture/release-engine.md`,
"The private runtime file is read once per operation".

## Recovery after SQL

Recovery is a check of a runtime the operator has already restored, without migrations,
automatic SQL rollback, starting the candidate or turning a failed attempt into
a succeeded one. First the actual state of the SQL, the processes and the surface has to be established.
Partially executed or unknown SQL is not accepted by this API. Restoring a
backup with a rollback of applied migrations does not fit this contract either.

If the failed candidate has already become serving, the command keeps one SHA:

```sh
bun run deploy recover-database-maintenance --sha <failed-and-serving-SHA> --attempt <failed-attempt-UUID>
```

If the SQL has completed but the candidate start/current switch are both `not-attempted`, and
the operator has restored the previous runtime, both identities are declared explicitly:

```sh
bun run deploy recover-database-maintenance --sha <failed-candidate-SHA> --attempt <failed-attempt-UUID> --serving-sha <restored-predecessor-SHA>
```

If the failed release's directory is already gone (removed by something other than the regular GC, `.release.json`
unavailable) while the maintenance record remains in `manual-required`, add
`--release-retired --release-root <directory>` (`--serving-sha` is required): the boundary "SQL
completed, the candidate did not start" is proven by the saved attempt, the sealed rehearsal
receipt and the authenticated predecessor, not by the metadata of the removed release.
`--release-root` is a tree built from the failed release's commit (`git archive <sha> | tar -x`
and everything the project's release installation provides: dependencies, the env link, native packages from its
host requirements): host requirements, migrations, their safety check and the maintenance
capability run in it. The receipt's sealed identity files must match the tree
byte for byte; build outputs are not reproducible and are not claimed. The receipt carries
`retiredRelease: true` without `metadataDigest`.
`--dry-run` performs the same source reading and a read-only database inspection and
prints `databaseMaintenanceRecoveryPreview` without entering maintenance or writing a receipt:

```sh
bun run deploy recover-database-maintenance --sha <failed-candidate-SHA> --attempt <failed-attempt-UUID> --serving-sha <restored-predecessor-SHA> --release-retired --release-root <rebuilt-tree> --dry-run
```

The project's release runner (`runReleaseProjectCommand`) forwards `deploy` arguments to the
deploy handler; the direct native API is `recoverDatabaseMaintenance({project, sha, attemptId, servingSha})`.
The transport delivers the installed engine and the declaration, holds the deploy lock and
checks the durable receipt it receives. The version of the old serving runner does not determine
the version of the recovery engine.

DevKit authenticates the failed attempt, the checksum of the sealed candidate, the exact unresolved
activation intent, the previous bindings and the absence of a candidate start/current switch.
The migration inventory/checksums, the backup and the actual target schema are checked against
**the failed candidate's tree**. Runtime outputs, fresh native epochs and protected/public
HTTP are checked against **the actual serving generation**. A change of any source,
process or schema during the check refuses. On a refusal after entering recovery the
engine tries to close the surface again. If the re-close is not confirmed, both causes
are kept in the failed receipt; maintenance protection is not considered proven.

`verifyRecovery(context, backup)` must check the saved backup and return
`backup`, the whole `appliedMigrations`, `schemaDigest`, `expectedSchemaDigest`.
The two digests must match on the actual schema, and the inventory must match the sealed transition.
The pre-migration `verifyBackup` does not replace this check: it may require
stopped writers and proves a different boundary.

The original failed attempt and maintenance record are immutable. A new recovery receipt
binds their digest to the SQL proof, the serving process snapshots/native instances and
fresh verification. Immutable snapshots of the candidate/serving metadata and of the rehearsal
keep this proof across a repeated deploy of the same SHA and across GC. The projection
means "SQL completed, maintenance closed, serving verified" and keeps the failed
status of the original attempt. The next ordinary deploy does not repeat SQL that has already run.

The consumer must install the ready DevKit artifact and rebuild its runner through
the ordinary contract. Admission uses the accepted implementation identity and
package inclusion/publication proofs; an anticipated future version number is not
proof of delivery. Applying recovery and the production rollout
remain separate operator actions.
