---
title: Connecting project nginx logs through the node owner
description: Route declaration, verification of effective contexts, inventory, writer receipts, generations and a separate migration of the shared scanner protection.
type: architecture
status: active
created: 2026-10-01 15:32 +07:00
updated: 2026-12-26 05:40 +04:00
---

The project declares the required policy next to the route role. Log paths, UID/GID,
the nginx executable and the scanner snippet belong to the installed node profile.
A route without `logging` keeps the ordinary contract; logging needs no epochs.
A node without `routes.logging` in its profile refuses a route that asks for it, unless the route says
`optional: true`: then it gets the logging where the node has it and goes without elsewhere. The routes
`defineApp` writes by itself are optional.

```ts
routes: [{
  id: 'web',
  targetId: 'web',
  logging: {
    owner: 'node-owned',
    ordinary: { errorLevel: 'warn' },
    security: 'node-owned',
  },
}]
```

The node profile adds `routes.logging`, described by the strict
`NodeRouteLoggingOwnershipSchema`: `nodeId`, `logRoot`, `securitySnippetFile`,
`securitySnippetSha256`, `securityAccessFile`, `accessFormat`, `securityFormat`,
`retentionSeconds`, `maxGenerations`, `maxBytes`, `writerUid`, `writerGid`.
The snippet digest is the SHA-256 of its text after `trim()`. The node owner verifies the scanner
conditions and seals exactly these bytes. `logRoot` is not a consumer selector;
the project namespace name is the SHA-256 of the deployment identity and the route ID.

`stitchdevkit/release/node-control` exports strict route-logging schemas,
`routeLogSources`, `renderRouteLogging`, `inspectDeploymentRouteLogInventory`.
The inventory holds three sources: project access, project error and shared security.
Each source has a stable ID, writer, format/semantic revision, retention,
permissions and reset capability. `shared-security` always has `resetCapability:
'forbidden'`; the strict schema rejects turning it into a project purge.

The renderer sets project access and shared security in one server context with
complementary `map $status`: status 444 writes only the security sink, all other
statuses only project access. The scanner snippet keeps the verified 444 guards;
project error gets a separate `error_log` with the declared level. The policy
extends to both listeners, all domains, the API and the WebSocket proxy path.
An own `access_log` in a final `location`, `off`, an extra writer, a wrong condition
or error destination makes the inventory `unresolved`.

`nginx-grammar` is the only lexer/include parser for the renderer and `nginx -T`.
It accounts for quoted strings, escapes, comments, `http/server/location/if`,
named/internal redirect contexts, inheritance, several access/error directives
and conditional destinations. `nginx -T` sections are the include catalog:
an unresolved include, a dynamic path, a recursive include, an extra section,
or unsupported conditional logging give a refusal or unresolved. Limits are 16 MiB of
config, 100 000 expansions and 32 include levels. The inventory checks every
possible final context; an HTTP redirect that ends in a server context
and a named location are also part of this coverage. Nginx chooses the final location on
an internal redirect, so inheritance from the outer location alone is not enough.

`applyDeploymentRoute` runs under the node lock the existing foreign fingerprint,
preparation of dedicated writers, the fragment write, `nginx -t`, reload, the effective
inventory and the writer proof. It needs `stateRoot`: that owns the generation ledger.
The default nginx driver confirms new writers with a condition wait after signal acknowledgement: a shared monotonic deadline of 10s, the remaining budget for each /proc snapshot and cooperative cancellation. Only the exact `writer-not-open:<required sourceId>` is retried; mode/UID/GID, identity, permission, unavailable or foreign source reasons refuse at once. An expired deadline names the remaining sources, even if the inspector has not finished. Old workers with live WebSocket connections are not required to exit. The read-only `inspectRouteLogWriters` stays a one-shot snapshot.

On Linux the writer proof checks an exclusive regular file without symlink/hardlink, mode 0640, UID/GID and
an nginx device/inode that is actually open for writing. A read-only descriptor does not
confirm a writer. The shared `inspectRouteLogWriters` accepts optional `writerPids`,
resolved by the native runtime owner: an explicit empty set does not start the nginx
fallback; inspection is bounded by a deadline, the number of processes and descriptors. On a mismatch, a failed reload or
an unverified ledger the previous bytes are restored. The shared source is only read
during preparation. The inventory is available in `NodeRouteFragment.logging`,
the route registry and the optional `HostRoutingRow.logging`; a missing node logging owner
for an opt-in role does not turn into `serving`.

`configSha256` is bound to the whole effective configuration of the route itself.
`writerConfigSha256` covers sources, destinations, formats, conditions,
permissions and the approved scanner digest. The ledger uses the writer digest:
an upstream release, a TLS renewal or a rollback keep the writer continuous,
while a change of the logging configuration requires a new proven generation.

A new inventory does not assign old shared error records to the project.
`historicalBoundary.from` is the measured successful activation, and `earlier: 'gap'`
stays an explicit boundary. A read-only inspection without an activation receipt gives `from:
null`. An archived shared error stream of unknown ownership cannot be declared
project zero.

The module `src/node/logs/log-generation-owner.ts` (internal, not a package subpath) holds one durable
producer for file sources. `initializeOwnedLogGenerations` records the start
of proven ownership; `rotateOwnedRouteLog` writes an intent,
renames only the dedicated source, creates a new file, calls the installed
nginx reopen and checks that the new inode is open and the retired inode is closed. After
that the old generation is sealed.

The reopen is performed by the writer itself under its own account: the nginx master opens logs as root
at startup, and on `nginx -s reopen` each worker opens the file again as `writerUid`.
So a directory the worker cannot enter works until the first rotation and then leaves
the workers writing into the renamed file. Source preparation (`prepareRouteLogSources` with
the node's `logRoot`) gives the writer search permission on every level from `logRoot` to the route directory:
a level without it gets the `o+x` bit — open a known name, without listing. `node-log-rotate`
does this on every run for every existing source, not only for the one being rotated:
the reopen reaches all logs of the writer, and an inaccessible directory of a neighbouring route would give a refusal in
its error log on every rotation. Directories above
`logRoot` belong to the machine and are only checked: an ancestor the writer cannot search gives the refusal
`log-parent-not-searchable:<directory>` before the rename. The permission is determined by the owner bits and
`other`; the node does not declare the writer's group membership (`writerGid` is the group of the file readers).

A rename that the writer did not follow is rolled back while the fresh file is empty: the retired file
is renamed back, the intent is cleared, the error is
`rotation-reopen-unverified:<reasons>; rolled back`. If the fresh file already holds bytes,
the reverse rename would lose them — the intent stays pending (`…; still pending`). The ledger keeps the ordinal, device/inode, byte bounds,
prefix and the full content digest; a lost middle rotation, copytruncate with regrowth,
a change of old bytes, config drift and a clock going backwards give a refusal. Filename scanning
does not replace the ledger. `retentionSeconds` is a declaration of the expected time
coverage; `maxGenerations` bounds the files actually retained and can shorten
the coverage under high load. After eviction the frontier moves, earlier windows
get `continuity: 'unknown'`. DevKit has no ledger reader: the function that returned the
retained inventory of a window from it was removed because nobody called it; the ledger is written by initialization,
rotation and reset.

The shared strict `OwnedLogSourceSchema` (internal module `contract/owned-log`)
distinguishes `runtime-out/runtime-error/runtime-combined` from route sources,
keeping the native parser revision. The route DTO narrows it to nginx kinds and
`nginx-route-logs-v1`; a runtime producer does not substitute an nginx name for its semantics.
Runtime rotation requires a writer inspector passed by the installed owner;
an nginx FD proof does not prove a PM2/systemd reopen.

A pending rotate whose rename is proven (the destination inode equals the ledger's active inode) is completed by the next
run itself (`resumeOwnedRouteLogRotation`): it repeats only the idempotent reopen,
checks the writer and seals the generation, and on failure rolls back or leaves it pending by
the same rule. An ambiguous crash — an eviction or a rename without proof — leaves
a durable pending action and blocks the next rotate.
`reconcileOwnedLogAction` from the internal module
`src/node/logs/log-generation-reconcile.ts` requires a reviewed state digest
and the proof `accept-performed` or `confirm-not-performed`. Reconcile does not
repeat the rename/eviction; it only accepts verified effects.
Runtime sources require the same trusted `inspect` of the installed owner
as `rotateOwnedRouteLog`: the native inspector resolves the exact writer PIDs and proves
an open active inode together with a closed retired inode. A missing inspector,
a foreign/unopened writer or a still-open retired FD leave the intent pending.
nginx uses the built-in inspector; shared-security reconciliation is forbidden.
Owner rotation is called by the node command `node-log-rotate`: the node installation puts it into
the `ExecStartPost` of the update unit (`node-surface-update-unit`), so after every update
check each project source with `preserve-inode` by the verified route inventory
that has reached half of its `maxBytes` is rotated (half, because the ledger does not capture a
file the size of the limit or larger). A completed rotation is printed as `resumed`. A pending action without
a proven rename is printed by the next run as `pending` with a `stateDigest`, and the operator accepts the performed effect or confirms that there was none with the command
`node-log-rotate --reconcile <source> --state-digest <digest> --decision <accept-performed|confirm-not-performed>`.
The project does not copy a logrotate/config writer into its repository.

## Renaming a node

When an operator declares `renameNodeFrom` in the node profile and `routes.logging.nodeId` still
names that prior ID (either during the initial `renameNodeIdentity` pass or on a follow-up install
where `node-identity.json` already carries the new `nodeId` with `renameNodeFrom` in
`previousNodeIds`), installation validates all ledgers under `runtime/log-generations/` before
changing the identity, then atomically rewrites `writerRevision` (`nginx-<from>` → `nginx-<to>`)
for project route-log ledgers and moves the shared security ledger from
`sha256("nginx-security-<from>")` to `sha256("nginx-security-<to>")` (`renameRouteLogOwner` in
`src/node/logs/log-generation-rename.ts`), updating `routes.logging.nodeId` to the new ID in the
same switch. `configDigest` is updated for the shared security ledger from `routes.logging`, and
for project route-log ledgers when live `nginx -T` matches the prior `writerConfigSha256` on the
running host (`targetRoot === '/'`). Any symlink, corrupt ledger, key/writer mismatch, unrelated
`nginx-*` writer, pending rotation/eviction, backward clock, or existing destination security
ledger refuses before writing anything; a write failure mid-batch rolls back already-written
ledgers in reverse order. Non-nginx runtime ledgers are left untouched.

Owner candidate tests check real temporary nginx `-t/-T`, ordinary,
TLS/www/API/WebSocket, 444 scanner, neighbor, proxy error, permissions,
rotation/reopen and rollback. This is code-ready evidence. Published artifact adoption,
installed node policy and a separately permitted shared host activation are checked
within their own boundaries; local conformance does not claim production activation.

## PM2 writer timestamps

Native PM2 activation sets `exec_mode: fork` and `log_date_format: YYYY-MM-DDTHH:mm:ss.SSSZ`.
Every plaintext/JSON/multiline line gets a timestamp with the daemon's explicit offset. `time:true`
is not used: PM2 replaces this format with a timestamp without an offset. JSON log wrapping and a cluster
writer are not canonical. The offset is not derived from the child TZ; `[Z]` is not substituted for a measured
timezone. Complete newline-terminated records are supported; PM2's chunk framing limits remain
a property of the supervisor, opaque/incomplete records get no invented time.

The writer contract is verified by an actual readback after start/reload/rollback. An old retained
boot separately confirms executable/cwd/env/SHA; a missing writer format requires reconcile,
not a skip. The first rollout of an old installation must select all affected PM2 processes. A selective
release with remaining untimestamped unselected processes deliberately refuses before mutation;
the engine does not widen the selection automatically. Initial legacy recovery keeps the captured predecessor
writer configuration. Old untimestamped bytes and earlier receipts are not rewritten and remain a gap.
