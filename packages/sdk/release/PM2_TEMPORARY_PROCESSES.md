---
title: Temporary PM2 registrations during handoff
description: The exact lifecycle of temporary registrations, the resident read API and a verifiable resolution of the historical gap.
status: active
created: 2026-10-25 07:12 +07:00
updated: 2026-11-24 22:59 +08:00
type: architecture
---

# Temporary PM2 registrations

A temporary process is declared by the adapter that creates it. The release controller
writes the exact name and incarnation of the registration into the existing activation
checkpoint and attempt archive. A name with a particular suffix, absence from the current
PM2 list and the end of the process do not by themselves prove retirement.

## Recording the lifecycle

`createPm2TargetBindingHandoff` takes two capabilities in `temporaryProcesses`:

```ts
temporaryProcesses: {
  declarations: (context) => [
    { logicalProcess: 'api', processName: exactTemporaryName(context) },
  ],
  readInventory: async (context) => readRawPm2Jlist(context),
},
```

`declarations` covers each changed logical process exactly once.
Skipped and permanent process names are forbidden. `readInventory` returns the
unmodified stdout of `pm2 jlist` from the same supervisor that performs start/delete;
its parser belongs to DevKit. The CLI uses `pm2CliEnvironment()` with the activation environment
added explicitly. The inventory is limited to 4 MiB.

The controller checks that the exact names are absent before start and keeps the intent through
the engine-owned `activation.checkpoint`. After start it keeps `pm_id`,
`created_at`, PID, start time and the exact release SHA/root. A repeated name with a different
incarnation does not count as the same registration. The intent is kept before cleanup;
`retired` requires a fresh observation of absence after cleanup. A refusal of the checkpoint
or of the readback does not become success. A partial start goes through the same recovery;
a registration that was never observed stays `unavailable`, even if the name is already absent.

Without explicit capabilities the handoff does not attest the temporary lifecycle. This
does not mean there were no temporary processes. Existing receipts are not supplemented
with invented fields. A successful opted-in activation requires `retired` for all of its
declared temporary registrations.

## Reading through the resident client

The existing operation `node-targets-read` is used:

```ts
const response = await client.call(nodeReadRequest({
  operation: 'node-targets-read',
  temporaryProcesses: {
    identity,
    processNames: ['overlap-west'],
    after: null,
    limit: 100,
  },
}));
```

The public schemas and their paired types are in
`stitchdevkit/release/read-only/contracts`:
`Pm2TemporaryProcessReadInputSchema`, `Pm2TemporaryProcessHistoryRecordSchema`,
`Pm2TemporaryProcessPageSchema`. The pure contract does not load the operational engine.

`result.temporaryProcesses` has the schema `pm2-temporary-process-page/v1`:

- `ok`: `revision`, `records`, `complete`, `nextCursor`;
- `stale-cursor`: the recorded evidence or the catalog changed; start reading again;
- `unavailable`: `unknown-deployment`, `permanent-target`, `history-unavailable`,
  `history-corrupt`, `history-incomplete`, `history-conflicting`, `limit-exceeded`.

A record holds the deployment identity, logical process, exact name, release SHA,
attempt/invocation/activation IDs, `registrationId`, `registration`, state,
`observedAt`, `originalDeletion` and `evidenceDigest`. A native registration holds
`pmId` and `createdAt`; a historical registration holds `pmId`, `registeredAt` and the digest of the
retained proof. The registration ID includes the incarnation, not only the name or SHA.

A monitor matches a record with its own specific baseline registration and a fresh
supervisor observation. An old retirement of the same name does not permit the disappearance of a
new registration. `complete` means the end of pagination over the recorded evidence;
it does not attest the absence of unrecorded history. An unknown name and records in
`planned`/`unavailable` give `history-incomplete`, not a green empty result.

The reader uses the existing attempt archives, the active metadata checkpoint and
separate reconciliation receipts. The verify copy of a retained serving activation does not
count as a second creation. Pages survive a restart of the resident service; the cursor
is bound to the digest of the exact records and to the catalog revision. Limits: 2048 entries in each
folder, 2 MiB per file, 64 MiB for the whole read, 100 records/256 KiB per page.
The full cause of a refusal stays in internal diagnostics; a closed code goes outside.

## Resolving the historical gap

`reconcilePm2TemporaryProcesses` from `stitchdevkit/release/adapters` takes
`project`, `request`, `verifyHistorical`, `dryRun`, `expectedProofDigest`.
The request names the request UUID, deployment identity, serving SHA, exact process
names and original attempt references `{sha, attemptId, sha256}`. The public request,
verification and receipt schemas/types are exported from the same subpath.

The product-owned `verifyHistorical({request, attempts})` checks the immutable creator
source and the saved native registration evidence. It returns:

```ts
{
  status: 'verified',
  coverage: 'complete-for-requested-registrations',
  evidenceDigests: [sourceDigest],
  registrations: [{
    logicalProcess: 'api',
    processName: 'overlap-west',
    attemptId,
    pmId,
    registeredAt,
    proofDigest: sourceDigest,
  }],
}
```

Or it returns `unavailable` with `source-unavailable`, `history-incomplete` or
`history-conflicting`. The digest by itself does not attest the interpretation of the source: the provider
must check the creator, exact names, native registration identity and the completeness of all
retries, not build the name from a suffix. The controller separately checks the original
attempt hashes, identity, selected logical processes, time bounds and coverage.

Under the existing deploy lock the controller calls the provider twice and checks that
current, the archives and the manager identity are unchanged and that every exact name is absent from
live PM2 and from the saved boot dump. The supervisor is read through a bounded native RPC,
without a CLI command that could start a daemon. The presence of a registration forbids the reconcile.

A dry-run runs first; a write requires its exact proof digest. The new receipt
is saved atomically, separately from the original evidence; a repeat of the same operation
returns the same receipt and checks its content. A changed request, proof,
registration or archive is refused. The application source, PM2 registrations,
SQL, the current link and the original receipts are not changed.

The result is `reconciled-absent`, `originalDeletion: not-established`.
It proves the current disposition of the confirmed historical registrations;
the original delete and its time are not declared proven. Incomplete saved
evidence remains a refusal; a new snapshot does not become the former baseline.
