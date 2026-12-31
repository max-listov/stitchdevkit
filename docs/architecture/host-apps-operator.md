---
title: Host applications operator surface
description: Manifest-authorized host inventory, observation, logs, reconciliation and exact restart through the standalone apps command.
type: architecture
status: active
created: 2026-08-23
updated: 2026-12-30 14:09 +04:00
---

# Host applications operator surface

## Compatibility, diagnostics and the resident lifecycle

Before publication the writer creates a bounded pending catalog and asks the live resident to parse
it with its own schema. The local operation `catalog-reader-capability` is not part of the Wire API;
it takes no path and reads only the pending file beside the installed profile's catalog.
The answer is bound to the candidate's SHA256 and the reader's PID. No answer, an old protocol or a
schema error is a refusal before catalog.json is replaced. Preflight checks the same future deployment
without publication.

The writer and the installer are serialized by one kernel catalog lock. Before the switch the installer
runs the compiled candidate with `--check-catalog`, so a downgrade to a binary that does not read the
current data is refused. Then it checks the live PID and the readiness of all declared sockets;
a current symlink or manager PID without this proof does not mean active. Projecting a
host-shaped root does not start services and is not declared a live activation.

On a switch/readiness refusal the installer, under the same lock, restores the previous profile,
command links and unit, restarts the previous generation and checks its PID and snapshot.
The catalog is not restored from a copy: a change to its bytes forbids rollback. A restoration
error is returned together with the original cause, rather than turning into a successful
installation. A first installation without a previous generation stops the service that is not ready.
Capabilities, Wire declarations and retention are published only after a successful reader proof.

On macOS and Linux the catalog and observation lane are taken from the installed layout. The socket
server binds under a separate short name; the stable endpoint is a hard link to the same
socket inode. Closing the old server does not delete the new generation's path. The owner cleans only
its own inodes, and losing a required endpoint ends the resident with an error for supervisor recovery.
The service returns the exit status to the calling multicall entrypoint: `1` when the socket is lost,
`0` on SIGTERM/SIGINT. The entry point sets the process exit code after writing the lifecycle
`stopping`/`stopped`; assigning the code inside the service does not replace the returned result.

The resident starts with `BUN_GC_TIMER_DISABLE=1` and `MIMALLOC_SCAVENGER=0`, in the systemd unit
and in the LaunchAgent alike (`node/resident/resident-runtime-environment.ts`). Bun otherwise
collects on a timer whether the heap grew or not, and for a reader that answers small reads all day
that timer was half of what it spent: on a Linux node under its usual polling, the same build took
3.67% of a core with the timer and 1.86% without it, at the same memory; collections still run as
the heap grows. Likewise, mimalloc v3 spawns a `mi-scavenger` thread waking every 100 ms to scan
arena bitmaps (~0.55% of a core continuously); `MIMALLOC_SCAVENGER=0` disables only that periodic
polling thread while leaving normal allocator purging (`purge_delay` and `purge_decommits`) intact
so RSS stays bounded. The service takes both out of its environment once it runs, so a program it
starts does not inherit them.

Less memory is not to be had by more switches. The reader holds 117 to 167 MB on a Linux node, of which
50 MB is live heap. Tried on the live service (2026-12-30): without the optimizing compiler and with a
heap sized for 200 MB of memory it held 117 MB at 2.96% of a core, and with a collection every 8 MB
145 MB at 2.94%, against 167 MB at 2.38%.

What the resident reads on every request — the stat fingerprints of its caches, small declared files
(`readBoundedRegularBytes`), dev stand units, the anchored walks of recoverable paths and the walk
that finds checkouts — is asked synchronously, on the thread that runs the read. Bun hands each
asynchronous filesystem call to a worker of its pool and back, and for a local `lstat` that round
trip measured about fifteen times the call: 217 calls of a presence check cost 21.6 ms of a core
asynchronously and 1.4 ms synchronously. The event loop waits for one local metadata call, which
is less than the handoff it saves; a tree walk of unbounded size (`measureDirectoryBytes`, the source
scan) stays asynchronous and yields.

A host apps snapshot is validated once, by the operator that builds it, and carried through the
resident processor via a producer-validated `WeakMap` mark (`node/resident/validated-snapshots.ts`)
so the response envelope does not re-parse the whole payload a second time (unmarked or external
objects still go through full schema validation fail-closed). The dev stand overlays
(`host-apps/dev-stand-overlay.ts`) validate the rows and errors they add, and the installed
runtime the node plane and engine freshness it adds; validating the whole snapshot again in each
layer cost a read 7 ms of a core. Local resident audit entries (`resident-read/audit.jsonl`) append
synchronously with the same `0o750`/`0o640` permissions and 16 MiB rotation bound.

For repeated machine reads the existing `stitchdevkit.node-observation` typed service is used, locally
the resident client. `apps --json` remains an operator CLI and also reads the resident, but each run
pays for loading the shared executable, the profile and serialization.
A new request ID means a fresh read; the same ID is a bounded replay, not a refresh mechanism.
Access through Wire keeps the caller/operation grants. The local socket is not a way to
bypass them from another machine. Unavailability, a refusal, a damaged answer and exceeding the limit
do not mean a successful empty snapshot.

`apps audit <requestId> --json` reads only the owner's local audit (root or the owner of the
file), not Wire. The limit is the current and one previous generation, up to 17MiB each;
a symlink and a foreign file are refused. The causes of operation-failed are kept as a typed code and
bounded structural paths, without values, arbitrary field names, messages or a stack. The consumer's
answer stays safe. A failure to write the audit is marked separately and does not poison the next
requests.

## The observation failure boundary

The systemd contract, parsing and driver live in separate modules; the operator owns the snapshot,
revision fencing and the control policy. Systemd batch reads are performed in parallel and a batch
error never turns into an empty successful list. Control keeps the strict inventory and does not
restart a process on an incomplete snapshot. A missing PID is allowed for a stopped process; for an
online one it is an error.

The cross-node identity, route inventory and federated read model built on this host-local truth are
documented in [node-control-plane.md](./node-control-plane.md). This operator remains node-local;
federation derives a view and never becomes a second runtime registry.

`apps` is one projection and bounded control surface with an installed `host-apps-profile/v1`.

`apps list`, `apps --json` and non-interactive output describe the local node. A remote
`--node <alias>` or `--overlay` in these modes fails with `APPS_CONSOLE_REQUIRED` before
reading a snapshot. Use `apps --node <alias>` or `apps --overlay` in an interactive terminal
to select the console view. Explicit `--node local` takes precedence over a saved overlay.

`apps --help` and `apps --version` are available without a node profile. Runtime operator
initialization is lazy and shared within the command invocation; inventory and mutations still
require valid node configuration and report initialization failures through the CLI error contract.
`systemd` reads authoritative active manifests plus systemd/cgroups on Linux; macOS uses `launchd`.
On Linux `mode: 'systemd'` nodes, the read-only operator also merges managed `systemd` development
stands discovered strictly from installed `[X-StitchDevKit-DevStand]` unit files (and ad-hoc
`[X-StitchDevKit-QuickRun]` units) into `host-apps-snapshot/v4` and `operator.presentations()`
(`host-apps-presentation-asset-read`).
Foreign systemd units, symlinks, and reserved infrastructure prefixes are ignored; base `revisionSha256`
and `catalogRevision` remain unchanged so observed restarts stay fenced, while `hostAppsStateRevision`
observes row transitions. `apps doctor` accepts `stopped` rows whose `management` is `'declared'` or
`'ad-hoc'` and `stopped` `'release'` rows with an explicit `operator-stopped` intent, while
degrading on `failed`, `missing`, `degraded`, or `observer-unknown` rows and any unexpectedly
`stopped` `'release'` row.
It does not supervise processes, persist a mutable process dump, discover projects from the
filesystem or introduce a daemon. Production installation uses `systemd` on Linux and `launchd` on macOS.

`apps ports` prints the node's port map (`node-port-map/v2`): the port each deployment holds under
the variable it reads with the standby port beside it for a role behind the node's traffic switch,
the ports held outside the suite (external occupants), runtime leases, quarantine, the
deployments that declare they listen on no port, and what is free in the range. `apps occupy
--name <n> --port <p> --reason <why> --permanence permanent|until-released` records a listener
the suite does not run — a database, the router, an application still started by hand — so the
node never issues its port; a port a deployment holds is refused by name, and the same
declaration twice is unchanged.

`apps deployment-root-relocate <project> <deployment> <environment> --to <runtimeRoot>` moves a
retired deployment's recorded runtime root in `deployment-roots.json` (setting `origin: "declared"`
whenever `runtimeRoot` changes, and preserving the recorded `origin` during checkpoint-only recovery)
and aligns its inactive release-observation checkpoint under the canonical `catalog → deployment-roots
→ observation-index` lock order. Relocation refuses active catalog or observation deployments, foreign
root overlaps, protected system, home, and state paths, symbolic links, `.git` checkouts, and foreign or
corrupt journals, and rolls back `deployment-roots.json` if aligning the observation index fails.

`deployment-retire` clears `routes.json` inside step `route` immediately after removing the nginx
fragment (and idempotently on resume), skips process teardown for `static` targets while still
refusing unsupported `docker` targets, captures the retired `retiredReleaseSha` and
`retiredRuntimeRoot` from `unregisterHostAppsDeployment` and persists them on the
`deployment-retirement/v1` tombstone before retiring node release observation, and implements
fail-closed `--remove-data yes` in the installed retirement driver
with preflight safety validation before teardown and tombstone preservation if data removal fails
after the five retirement steps complete.

Two read-only inspection commands support fail-closed pre-activation source gates after
`deployment-retire` → `apps deployment-root-relocate --to <newRoot>` (before the first deploy into
the relocated root creates `<newRoot>/current` and re-registers `catalog.json`):

- `apps deployment-retirement-state <project> <deployment> <environment> --json` reports one of
  `active`, `retired`, `incomplete`, `absent` (exit `0`), or `corrupt` (exit `1` when authoritative
  node state cannot be read or validated) (`deployment-retirement-state/v1`). An active
  `catalog.json` row always reports `active`; an `active`/`accepted` observation checkpoint reports
  `active` except during pre-activation at the relocated root before `<runtimeRoot>/current` exists;
  a double-read of the retirement tombstone refuses concurrent retirement transitions.
- `apps deployment-retired-manifest <project> <deployment> <environment> --distribution-dir <abs> --relative-path <rel> --json`
  re-verifies `status: "retired"`, enforces strict non-symlink containment inside `runtimeRoot` and
  an allowlisted manifest path (`manifest.json` or `channels/<channel>/manifest.json`, bounded to
  256 KiB), and returns `deployment-retired-manifest/v1` (`found`, `absent`, or `refused`, refusing
  when `distributionDir` was not copied from `retiredRuntimeRoot` while `dataRemoved` is `false`).
- During `direct`, `local`, `dispatched` (`runner gate`), producer-build deploys, and local
  `executeReleaseGates` / `executeEveryReleaseGate` runs opting into `retiredDeploymentHandoff`,
  when the target node confirms `status: "retired"` (with `activeSha === null` on deploy flows),
  DevKit materializes a `0o600` `retired-deployment-handoff/v1` file outside
  `DEVKIT_RELEASE_STATE_ROOT` and exposes its path through `DEVKIT_RETIRED_DEPLOYMENT_HANDOFF`
  (`RETIRED_DEPLOYMENT_HANDOFF_ENV`) paired with `DEVKIT_RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT`
  (`RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV`) bound to the gated repository root. Active
  deployments (including live HTTP `502`/`503` outages) never receive a handoff and strip any
  ambient `DEVKIT_RETIRED_DEPLOYMENT_HANDOFF` and `DEVKIT_RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT`.
  Component gates declared with `retiredHandoff: 'omit'` never receive the handoff, and unit tests
  running `runArtifactPublicationGate` on synthetic checkouts outside the gated repository root
  ignore the outer handoff automatically. In-place retirements with `--remove-data no` that leave
  `<runtimeRoot>/current` on disk keep a non-null `activeSha` on deploy dispatch and do not enter
  the deploy relocation handoff path.

On Linux, `pm2` is a bootstrap profile only while the durable catalog is empty. When a
node-surface upgrade finds registered deployments, the installer atomically adopts
`systemd` with the exact `systemd,pm2` adapter set. It preserves node
identity, environment, lifecycle transport, origin binding and unrelated profile fields, then
restarts only the resident reader. PM2 applications are observed through their catalog-owned
targets and are never restarted by this profile transition. Until adoption succeeds, a populated
catalog behind a global transitional profile is reported as typed `catalog-bypassed` degradation.

## Node identity

`node-identity/v1` lives in its own file inside the node state root
(`/var/lib/stitchdevkit/apps/node-identity.json`) and carries `nodeId`, `assignedAt` and the
version that assigned it. It is **assigned once**: the installer reads before it writes, and an
already-assigned node keeps its id across reinstall and across an upgraded host surface.

It does not live in the host profile, because identity must not depend on how the surface was last
installed. And it is never derived from the hostname: a machine that gets renamed must not become a
different node while the resources it owns still name the old one.

Three refusals, all by name and none repaired automatically: a corrupt identity file, a request
naming an id different from the assigned one, and an id outside the canonical
`^[a-z0-9-]+$` form. The last exists because the node id becomes the key of everything the node
owns; silently normalizing it would be a rename. A machine installed before this contract carries
its id only in the profile, and adopting that id is the migration — nothing is restarted.

The profile has two authors, and installation respects the boundary between them. The installer owns
identity and layout — `schema`, `nodeId`, `stateRoot` — and rewrites them on every run. Everything
else is operator policy: which sockets this node offers, what an ephemeral run may consume, which
part of the nginx tree is ours, how long a freed port is quarantined. Installation reads the
installed profile, carries operator sections forward structurally, and overwrites only what it owns
or what the command explicitly passed. Structurally rather than field by field, so a section added
to the schema is preserved without an installer change. Erasing a section is an edit to the file,
never a side effect of an upgrade — a deleted socket declaration surfaces one release later as a
fail-closed `node-socket-capability-unavailable`, which reads as an operator who never declared it.
For the same reason that refusal states only what it can observe: the profile offers no path for the
capability, and what it does offer.

Installing the export commands and authorizing a remote caller are two steps, and only the first is
this project's. The installer publishes every command in `NODE_COMMANDS` under the node's bin root;
whether a caller on another machine may invoke one is the transport's allowlist, and writing into
another system's configuration is the boundary this codebase holds everywhere else. The second step
is therefore the operator's, and it is a real step rather than an implied one — a node upgraded
across several versions keeps whatever allowlist it had, because nothing here touches it.

What this project owes instead is to stop being silent about it. A node's read commands were
installed and returning real records while the consumer reading them was refused by policy, and from
outside those two are the same answer: the feed was reported as unimplemented. So `node-plane-read`
carries an export inventory — every command, whether it is installed, what its symlink resolves to,
and, separately, which names are safe to authorize for a remote reader against which change the node
and belong in nobody's read allowlist. `deployment-register` and `deployment-retire` are the second
kind. Nothing in the inventory is proven by execution, because proving a mutating command works by
running it is not a self-report.

The answer carries two versions, and they answer different questions. The node surface — major,
minor, minimum major — is the contract, and a project reads it to know whether it can run here; the
inventory is additive behaviour and therefore moved the minor, which is what a consumer asks instead
of inferring the field's existence from its absence. The build is the version of the surface package
actually installed, resolved from the `current` link, and it is what an operator reads to see that a
node is behind. It was knowable only by looking at the machine: a fleet measured by hand held three
different versions across three nodes with thirteen minor releases between the oldest and the
newest, so every fix reached a consumer through a manual reinstall nobody was told to perform. A
node whose link cannot be resolved reports no build rather than a guess.

Capabilities are the opposite kind of fact and are published into `node-plane-manifest/v1` from the
installer's capability record and profile. The manifest carries its own monotonic revision and
digest, the exact installed engine version, `on-demand-multicall` invocation,
`batched-rpc` manager reads and the declared lifecycle topic. Linux installations also declare the
measured `resident-node-read/v1` Unix surface and `residentDaemon: true`; macOS declares them
when its profile enables the resident runtime owner. The service exposes the typed reads in
`nodeObservationContract` and never replaces the owner
journal: application snapshots and terminal-failure pages use their existing catalog and journal
authorities, while episodic lifecycle notifications and durable cursor replay keep their own retention. The
node plane reports the lifecycle binding separately from its topic; only an available root-owned
`stitchwire-events/v1` adapter is advertised as episodic delivery, while a declared unbound topic
remains an explicit cursor-read lane.
Dynamic lifecycle records stay in their owner journal and never enter this declaration. `apps`
reports identity, node plane and the typed installed-versus-signed-authority
freshness projection in the same snapshot; the freshness read never invokes update or install.
Retained snapshots written before a node knew these facts parse them as `null`, never fabricated
values.

An application row now keeps two identities separate. `activeReleaseSha` is the deployment-level
manifest selected as current; `binding` is the exact target-level SHA, immutable release root and
output digest map retained in process activation evidence. The systemd adapter proves the live
working directory and the PM2 adapter proves the bounded `DEVKIT_RELEASE_SHA`/`DEVKIT_RELEASE_ROOT`
environment. An actually measured disagreement is `process-binding-drift`. Missing metadata
does not establish a disagreement and cannot verify a binding.
Rows also project the compact `activationSet` identity from the active manifest. The digest names
the whole mixed-generation runtime; `binding` remains the authoritative per-target detail and is
never reconstructed by the consumer from the aggregate digest.
`devkit doctor` complements the node view by reporting signed-suite adoption, observation,
runtime-manifest and host-apps declarations separately, so a dependency-green but invisible
consumer is a typed incomplete adoption rather than an empty success.

Bootstrap inventory, the catalog PM2 observer and retirement read the manager scopes and OS UIDs already declared in
`host-apps-profile/v1.observedScopes.pm2`. Each scope uses the existing bounded, single-connection
PM2 RPC reader with package, socket and ownership checks. The reader never starts a daemon or
falls back to `pm2 jlist` after a native RPC refusal. A resident service without `HOME` still
reads its declared scope; legacy profiles without scopes use the explicit environment or the
native account's home. One failed scope makes the observation unavailable; the same process
name in two scopes is ambiguous for an unqualified lookup. An explicitly empty scope declaration
is refused; a measured empty scope is retained in the inventory revision. Declaration order does
not change the revision or bootstrap selectors.

`Pm2ManagerScopeSchema` is the canonical `{ managerScope, osUid }` identity. A current PM2
`HostAppProcessInstance` carries optional `scope` alongside manager id, PID, start epoch and
restart count. The verified RPC reader supplies this identity; a field inside a PM2 process row
cannot authorize another namespace. Retained instances without scope parse without a default
and remain readable. A mutation needs a fresh, verified scoped instance belonging to the native
UID of the controlling process; a foreign UID is refused without user switching.

Bootstrap selectors digest scope, UID and process name, so equal names and ids in two homes
remain distinct. Logs bind the same scope and instance into their source and cursor fences;
a cursor from another home or a replaced process returns a gap. Restart, the bounded CLI log
fallback and retirement explicitly address that home and its RPC/PUB/interactor socket and PID
paths, overriding ambient PM2 routing variables. Their readback uses the same selected scope.

PM2 rows carry optional `observation.status` and bounded `observation.failure` diagnostics.
`failure.reason` identifies the failing layer; typed cause codes, safe schema coordinates,
row indices and missing metadata identify the refusal without publishing process output,
environment values, arbitrary exception messages or paths. Original causes remain available
internally. Historical rows do not gain this field when parsed.

A unique running process with a positive PID and matching measured SHA and root verifies
the declared binding. A measured SHA or root contradiction remains drift even when the other
field is unknown. Otherwise incomplete metadata, unavailable reads, ambiguous names and invalid
rows produce `binding.status: unknown` and `state: observer-unknown`. A fully read empty
inventory produces `missing`; a stopped process remains `failed` with an unverified binding.
Artifact digest failures remain independent refusals, and systemd binding checks are unchanged.

## Where am I

`node-locator-read --project <id>` is the first command a consumer meets. It answers what deployments of
that project this node hosts, their environment and adapter, the loopback ports they serve on, the
domains they are reachable at, and whether the effective nginx config agrees.

It asks for nothing in return: everything it prints already exists — the node identity, the host
catalog, the adapter snapshot, `nginx -T`. A node that wants adoption gives before it asks; the
other order is a pure increase in requirements with nothing offered back. It is also half the
observation before half the authority: a node cannot become the authority on port reservations
without first learning to see the reality it intends to take over.

Five answers, and none of them deployments in for another:

- `confirmed` — the node knows this deployment and the fact agrees;
- `divergent` — the node knows it and the fact disagrees, naming what;
- `no-listener` — the deployment is healthy and serves no HTTP **by design**: a queue worker, a bot, a
  scheduled processor. Folding this into `unknown` would make a healthy application look broken;
- `unknown` — the node has never heard of this project, which is not an empty success;
- `unobserved` — the node knows the deployment but its adapter could not be reached.

The command selects nothing beyond a project name — no path, no unit, no command — and changes
nothing. Routing evidence is optional: a node with no nginx still answers about its deployments.

## Authority chain

A project registers in the catalog with `hostApps.enabled`, and what it may register is decided by
target, not by host. A systemd target owes its operator metadata, because the surface reads it; a
`pm2` target is admitted, because the node hosts that deployment even though it does not supervise
it, and the surface projects its row beside the systemd ones with an honest `unsupported` for every
proof only a cgroup can give. Logs are not one of those proofs, and the row answers `apps logs` like
any other. Anything else is refused by name as `host-apps-target-not-admissible`,
naming each target, rather than admitted into an inventory nothing can answer for.

Registration used to demand that every target be systemd — the older model where the adapter was a
property of the whole host. That model is gone from the observer and the check outlived it, so a
deployment under PM2 released normally and appeared nowhere in the node's inventory. Discovery stays
refused throughout: the observer is asked about one declared process name, never about everything
PM2 happens to run, because declaring a target is not the same as discovering one.

1. In `systemd`, a project opts in with `hostApps.enabled`. Both release publication and the installed command
   bind the single fixed file `/var/lib/stitchdevkit/apps/catalog.json`; neither a project nor an
   `apps` caller can select a second catalog authority.
2. Successful release verification publishes the exact content-addressed runtime manifest. The
   engine registers the project runtime root and the sealed target inventory in the host catalog.
3. `apps` reads the host catalog, then verifies every referenced per-project active manifest
   inventory and retained artifact. A missing, oversized, invalid or digest-conflicting artifact
   degrades the result and never becomes an instruction.
4. Actual state and cumulative counters come only from the exact systemd units named by the active
   manifest. Historical engine-owned unit bindings may be observed as `unexpected`; arbitrary unit
discovery is not used.

In `pm2`, process identity comes only from verified bounded native RPC reads of
the installed manager scopes. PM2 modules are excluded. Rows expose real status, PID, uptime,
restart count, CPU percentage and memory; an absent release binding is rendered as `unbound`, not a
fictional SHA. Logs and restart resolve only an exact process from the just-read snapshot. Restart
re-reads and fences scope/UID and PM2 id/PID/start/restart identity before `pm2 restart <id>`
in that exact manager scope.
Durable terminal failures remain typed `unsupported-contract` because PM2 does not provide the
systemd lifecycle evidence required by that contract.

On a mixed `systemd + pm2` node, selector resolution and revision authority
remain in the canonical catalog. A PM2 restart is delegated only after the catalog operator proves
the active manifest target, verified release SHA/root binding and unchanged catalog digest. The
bounded controller then re-reads and fences the exact PM2 instance before mutation and waits for its
online replacement in the same scope. The catalog passes the fresh row instance even when a
caller did not supply a frozen observation. It receives no caller-selected id, path or command. Systemd targets never cross
this adapter boundary, and a missing adapter, ambiguous instance, binding drift or readiness timeout
stays a typed non-success outcome.

A snapshot pays one manager RPC per configured systemd adapter or PM2 scope, not per target. systemd receives all exact
catalog-declared units in one `systemctl show`; each PM2 scope receives one native inventory read and projects only exact
declared names. Active-manifest inventories use an optimistic atomic registry snapshot and bounded
retry, never the writer lock. The writer lock itself is a kernel flock held by this process's file
descriptor: no `flock`/`tee` lock-holder child survives beside the caller. The PM2 inventory reader
never starts a CLI child or a daemon; row count does not multiply manager reads.

The authoritative selector is
`projectId/deploymentId/environment/targetId`. The shorter `app/process` spelling is a convenience;
collisions return `ambiguous-target`, especially for mutations.

## Read and mutation behavior

`apps --json` emits `host-apps-snapshot/v4`. Unknown counters remain `null`; a missing process keeps
its row. `v4` adds the required `management` discriminator (`'release' | 'declared' | 'ad-hoc'`) so
management origin is separated from `identity.environment`, and ad-hoc rows carry a deterministic
normalized `targetId` derived from the process name (upgrading from the legacy `"process"` target
resets persisted log cursors once). `v3` added `nextRestartDelayMs`, `schedule` and `traffic` (where
the node sends the routes of the row's target: through its traffic switch, straight to the process,
or `unavailable` with the reason; `docs/architecture/traffic-switch.md`) and the states
`crash-looping` (a role restarted `CRASH_LOOP_RESTARTS` times or more, or whose restart delay
reached its backoff ceiling) and `scheduled` (a scheduled role between runs, its timer armed and its
last run not failed); `doctor` counts `crash-looping` as degraded and `scheduled` as healthy. A
scheduled role's row reads its timer and the two records systemd writes as each run starts and ends
(`state/runtime/systemd/<unit>.run-started.json`, `.run-finished.json`): `failed` with
`scheduled-run-<result>/<code>/<status>` after a failed run, `stopped` while its timer is not armed,
`missing` when the timer's file is gone, and `observer-unknown` when systemd's answer names no
state for the timer. A DEV stand's scheduled role is read the same way, from its timer.
A failed run is also a `terminal-failure` event of the node: the event drop-in systemd runs after
the service stops records it like any other unit's. `apps restart` refuses a scheduled row with
`unsupported-contract` before anything changes: it has no verb for a timer.

Older readers strictly parse `host-apps-snapshot/v2` or `host-apps-snapshot/v3`, so the resident
node read answers `v4` to requests naming `snapshotSchema: 'host-apps-snapshot/v4'`, `v3` (omitting
`management`) to `snapshotSchema: 'host-apps-snapshot/v3'`, and `v2` to any other: without
`management`, `nextRestartDelayMs`, `schedule` or `traffic`, projecting `crash-looping` as `failed`
and `scheduled` as `running`. Current readers ask for `v4` first and fall back through `v3` and `v2`,
lifting older answers to `v4` with inferred `management`. The `v2` window closes in the first release
after 2027-03-01 (`HOST_APPS_SNAPSHOT_V2_REMOVAL_DATE`, `host-apps/snapshot-v2.ts`), which removes
the `v2` answer and the lift. The port map has the same
window: a node read of the ports that does not name `portMapSchema: 'node-port-map/v2'` is answered
`node-port-map/v1`, where a standby port is the row the registry holds under its standby key
(`devkit-standby:<VAR>`) rather than a field, and never among the free ones, until
2027-03-01 (`NODE_PORT_MAP_V1_REMOVAL_DATE`, `node/port-map-v1.ts`). Non-TTY, coding-agent environments, and explicit `apps list` / `apps top` emit a single compact flat snapshot without box-drawing characters: a concise node summary followed by one tab-separated line per visible process (`APP`, `STATE`, `PID`, `CPU`, `MEM`, `RESTARTS`, `UPTIME`, `RELEASE`, disambiguating duplicate `alias/process` labels with the full `selector`, collapsing single ad-hoc rows whose process matches their alias to `alias` alone, and keeping every cell unsliced after terminal sanitization). The stdout format stays identical across human shells, pipes, and agent environments without silently switching to JSON; `--json` remains the explicit full machine contract, global view flags (`--table`, `--count-by`, `--sort`, `--top`) bypass the TUI through the CLI transport, and bare `apps` on an interactive TTY opens the live console. In single-node grouped mode, both `declared` stands and `ad-hoc` processes sharing a `projectId` fold under one project header (using one shared group key across tree rendering and footer counts) while single-process projects stay 1-line rows; nested `ad-hoc` rows show their distinct process name (trimming a redundant `<project>-` prefix when siblings stay unique) across the table, group inspector, and control confirmations instead of repeating `process`. Inventory and evidence reads run independently of terminal input. Selection is
bound to the row identity and survives reordered inventory. Running counts describe process state;
unknown metrics remain unknown and aggregate metrics include measured coverage. Reads have finite
deadlines; failure retains prior evidence with an explicit stale/refusal marker. Navigation never
waits for a snapshot. Cell widths and screen height constrain every frame; resize updates the viewport.

| Key | Action |
| --- | --- |
| Arrows, `j` / `k` | Move selection or scroll the current view |
| Enter | Selected application details |
| `l`, `f` | Logs / failure evidence |
| `/` | Search applications; Enter accepts, Escape clears |
| PageUp / PageDown, Home / End | Page, beginning / end; End resumes log tail |
| Tab, Left / Right | Focus a pane in the wide split layout |
| `R` | Reload evidence after a source/cursor refusal |
| `u`, `s`, `r`, `d`, then `y` / `n` | Start, stop, restart, remove the selected application or group; confirm / cancel |
| `?`, Escape / `b`, `q` | Help, back, quit |

A dev stand is controlled by its own method and a quick run by its lifecycle, every request is
written to the node's control journal, and the inspector shows the application's last action, who
asked and through which surface ([dev-stands.md](dev-stands.md#control-from-every-surface)).

Restart confirmation captures selector, catalog digest, release binding and supervisor instance.
The owning mutation API checks that frozen observation again; removed/replaced targets return
stale-revision. The same fence protects command-line restart. Logs use bounded cursor slices;
gap/expired/refusal is shown rather than silently joining histories. Terminal text is sanitized
against injected controls; JSON retains the original typed data. Raw mode, cursor and stdin flow
are restored on quit, interrupt, EOF and error. Both stdin and stdout must be TTY; `NO_COLOR`
or `TERM=dumb` selects plain output with no control codes.

Human `apps list/status/top/logs/failures/events/doctor/reconcile/start/stop/restart/audit` and
cutover commands use readable domain views. `apps start`, `apps stop [--persist]`, `apps restart`,
and `apps logs` accept a single target selector, deployment, or `projectId`:

- Single-target `apps restart <target> --json` preserves its exact `HostAppsRestartResultSchema`
  contract (including `not-found` and `ambiguous-target` results) for `release` deployments and
  existing automation.
- Multi-target or `declared`/`ad-hoc` `start`/`stop`/`restart` dispatch through the unified
  `apps-control` unit controller on both Linux (`systemd` units) and macOS (`launchd` labels
  `com.stitchdevkit.dev.*` and `com.stitchdevkit.process.*`), recording every action in the control
  audit journal. Stopping a `release` deployment writes a durable `operator-stopped.json` intent
  keyed by `(projectId, deploymentId, environment, targetId, releaseSha)` so `apps reconcile` skips
  auto-restarting it and `apps doctor` stays healthy until `apps start`, `apps restart`, or a new
  release clears the intent. `remove` remains explicitly unsupported for `release` deployments
  (retirement uses `deployment-retire`).
- `apps logs <project>` merges bounded slices (or streams live with `--follow`) across every target
  belonging to that project, prefixing each line with `[<role>]`, while single-target `apps logs`
  preserves its exact `HostAppsLogSliceSchema` contract and cursor semantics.

`--json` selects schema-valid machine output; log follow uses the declared JSONL stream. All
commands share one StitchKit parser/registry/invoker and one lazy operator. Help/version and invalid
arguments never initialize the runtime owner.

Quitting during a confirmed restart restores the terminal immediately, cancels the owning
invocation and waits for its bounded child cleanup. `cancelled.effect: not-started` proves no
manager action began; `unknown` means the manager may already have accepted it. The catalog
owner preserves an accepted pending intent for `apps doctor`. Transitional standalone PM2
exposes the cancellation result but has no durable event journal or pending-intent registry.
Library callers can pass `HostAppsControlOptions` with a finite deadline and AbortSignal.

A remote reader that polls the snapshot for alarms reads it conditionally. The resident
`host-apps-snapshot` operation accepts an opt-in `knownRevision`: absent keeps the ordinary
`host-apps-snapshot/v2` answer; `null` or a stale revision returns
`host-apps-conditional-read/v1` with `status: full`, the revision and the whole snapshot, metrics
included; the revision the reader already holds returns `status: unchanged` with no snapshot. The
revision is a digest of the state an alarm is built from — composition, state, incident, release,
binding, pid, restart count, ownership, errors, the inventory digest and what a managed application
says about its lifecycle, health, readiness, resources and epoch. It leaves out `capturedAt`,
`engineFreshness.checkedAt`, the row metrics (`HOST_APP_ROW_METRIC_FIELDS`) and an application's
heartbeat (`reportedAt`, its own revision, capture times and request tallies), because those move
on every read of an idle node. Owner generation and caller are bound in, so a restarted owner or a
different authorization identity starts from a full answer. A crash, a restart or a release moves
the revision and arrives in the next read. A reader that wants live figures for a node it is
showing asks with `null`, which is always full. On a PM2 node `revisionSha256` digests the process
inventory (scope/UID, name, pm id, pid, status, restart count, start time, release binding), including
measured empty scopes, rather than the
whole `pm2 jlist` row, whose monitor block made it change on every read.

The producer boundary is a clean v2 cutover, while readers retain a strict v1 union and normalize
it into v2. Federated node observation applies the same rule to embedded
`release-node-snapshot/v1|v2`, so a current node can consume retained snapshots during a rolling
upgrade without making v1 writable again.
Systemd quota evidence accepts both bare microseconds and its bounded canonical duration rendering
(`us`, `ms`, `s`, `min`, `h`, `d`, `w`, `month`, `y`, including exact compound spans). Unsupported,
infinite, fractional-microsecond and unsafe values remain unknown and cannot satisfy policy.
Current systemd CPU utilization is derived from two observations of the authoritative cgroup
`CPUUsageNSec` counter against a monotonic clock. The counter stays an exact bounded unsigned
`bigint` inside the adapter/sampler and is projected as `cpuUsageNSecExact` decimal text; the legacy
numeric field is `null` above JavaScript's safe-integer boundary rather than rounded. The installed command takes one bounded 250 ms
warm-up sample before its first systemd result; subsequent live refreshes reuse only a sample for
the same selector, unit, main PID and activation timestamp. Counter regression, process/activation
change, non-positive elapsed time and windows over 10 seconds reset the baseline and publish
`cpuPercent: null`. This avoids both a main-PID approximation and a stale lifetime average; values
above 100% remain valid for a cgroup consuming more than one CPU. Transitional PM2 rows retain the
native percentage reported by its fixed snapshot and never enter the systemd sampler.

Every CPU, memory and task value has adjacent `metricEvidence`: `measured`, `warming`, `reset`,
`stale`, `unavailable`, `observer-failed` or `unsupported`, together with its adapter source,
capture time and bounded sample window where meaningful. Evidence explains absence; warming or an
unsupported cumulative PM2 counter does not by itself degrade a healthy application. The TUI detail
and `apps doctor --json` expose the same typed explanation.

The next release proves the serving generation by hashing its output trees against the binding
recorded at activation, and refuses at `activate` when they differ. `apps doctor` asks the same
question before then without reading a byte: `outputsWrittenAfterActivation` names every serving
output tree with entries whose change time is later than the release record (`.release.json`),
which activation writes last, with the count and the directories that took most of the writes,
and the doctor status is `degraded` while one is named. Declared `runtimeStatePaths` are left out,
as the hash leaves them out. A runtime that writes inside its output (Next.js image cache) declares
that path in `runtimeStatePaths`; the refusal at `activate` names the same tree
(`pm2-predecessor-binding-unproven: <process>; output tree changed since activation: <output>`).

`apps doctor` also reports `nodeRuntimes` (`<nodeStateRoot>/runtimes/bun-<version>-<sha12>/bun`):
every installed runtime binary, its integrity verdict (`verified`, `missing`, `digest-mismatch`, or
`not-regular-file`), and every retained release across all deployments on the node that holds it.
Missing, tampered, or unreadable runtime records degrade doctor status. Retained
`runtime-manifest/v1` files sealed by earlier DevKit versions (prior journal namespace formats,
retired process-named targets carrying `processName`, or earlier managed-application passport
shapes) remain scannable for their `boot`/`schedule` launcher references so historical retained
releases do not degrade `apps doctor` or stall runtime GC, while corrupt JSON, unknown top-level
keys, unknown target shapes, and malformed launcher paths or digests still fail closed as
`unreadableHolders`. A process hashes a runtime
binary again only when its `dev:ino:mtime:ctime:size` moves, and keeps a digest only when the file
stated the same before and after the read: bytes cannot change in place without moving `ctime`, and a
node snapshot read every few seconds hashed the 100 MB binary each time. Release cleanup removes
runtime versions referenced by no retained release on the node and retains any version still held
by at least one retained release of any deployment, failing closed when a holder or unsettled
candidate cannot be read.

`apps logs` resolves its selector only against targets in the current active runtime manifests of
the fixed host catalog. Retired targets, historical owned units and caller-provided unit/path/command
values never become log authority. The resolved declaration selects either the exact unit journal
or one relative file beneath the deployment's engine state root. File access walks held directory
descriptors with `O_NOFOLLOW`, accepts only a regular file and returns at most 1,000 lines/1 MiB.

The declared source is not a preference: it names the writer, and the slice believes it. A current
systemd target receives one deterministic `devkit-<digest>` journal namespace. The generated
unit binds both streams with `LogNamespace` plus `StandardOutput=journal` and
`StandardError=journal`; `operator.log`, the release error gate and `apps logs` derive that exact
namespace from the same immutable unit. The release also carries a checksummed journal policy with
bounded bytes, time, files and compression. Installation atomically verifies and publishes that
policy before the unit, and boot readiness compares the installed bytes and live `LogNamespace`
against `operator.boot.logLifecycle`. Missing or differing policy is non-canonical, not a warning.

The namespaced journal is the lifecycle authority because it rotates without an application file
descriptor reopen and preserves cursor semantics. External `copytruncate` is rejected: truncate
and fast regrowth can hide an interval while leaving the inode and apparent offset valid. A custom
rename/reopen file scheme would require another privileged writer protocol and restart evidence,
while the journal already provides bounded retention and a cursor that reports expiry as a gap.
Historical bindings without `logLifecycle` keep their combined append file unchanged; package
adoption alone never mutates them. A PM2 deployment keeps its declared PM2 files until an explicit
managed activation has installed and verified the namespace policy. Rollback restores the prior
unit and prior namespace policy from the same install checkpoint, so it cannot leave two rotation
authorities for one active writer.

A declaration that states a different source is refused by name as
`operator-log-source-mismatch`, and a systemd target the engine does not generate must state its own
source or is refused as `operator-log-source-undeclared`. Both streams share one authority because
a slice carrying stdout alone shows an application living and never shows it dying. The release
error gate captures the exact journal cursor before activation and reads from it after activation,
so a fatal line at a generation boundary remains part of that invocation's verdict. Lost or expired
journal cursors fail closed instead of silently falling back to a file offset.

The window is read whole, however much the application writes in it
(`scanJournalSince`, `adapters/systemd-host-journal.ts`). One `journalctl` run may print 1 MiB,
so the window is read in pages of whole entries: `--after-cursor` the last page's cursor,
`--lines=+1000`, `--show-cursor`, and `--until` the second the reading began, so an application
that keeps writing cannot keep the reading going. A page over the budget is asked again at half its
entries. Only the last line of a page is taken as its cursor, because a line the application wrote
may look like one. The gate stops at the first page that holds a match. A failed role's tail is the
end of the same reading. A window over 256 MiB refuses by name. Measured 2026-12-16 on a 17.97 MB
API journal: 91 pages in 0.84 s, the same bytes as one unbounded `journalctl`. Before this, a
release window over 1 MiB failed verification as `host-command-output-budget-exceeded`, though the
release had activated and served.

The cursor is the tail of the exact managed namespace, not the tail of a filtered unit view:
`journalctl --lines=0` cannot produce a cursor for an empty unit filter. When the namespace itself is
empty, the engine runs one fixed transient oneshot with the sealed `LogNamespace`, writes one bounded
engine-identified marker, synchronizes that journal and captures the marker's genuine cursor. The
application read remains filtered by its exact unit and begins after that cursor, so the marker cannot
become runtime-error evidence. A populated namespace needs no marker, while a failed bootstrap or a
lost post-activation cursor remains a release failure.

The same derivation covers a `pm2` target, from the same place: the engine binds PM2's
`pm_log_path` to the declared process's `logs.combined` and asserts that binding on every
activation as a condition of the app being canonical, so `operator.log` on a PM2 target names that
file and is derived rather than declared — a caller that states it is refused as
`pm2-operator-derived`, and a target naming a process the release does not declare is refused as
`pm2-operator-process-undeclared`. The slice had been answering `unsupported-contract` for these
rows, which named the contract for what was only a missing declaration: PM2 writes files, the slice
reads files, and nobody had written down which one. A stored manifest that pairs a PM2 target with
the journal is still refused, because that is not a source this node can read.

Because that file carries both streams, a pattern written for stderr would be read against every
ordinary line the application prints. `runtimeErrorSignals.errorLog` is therefore refused for a
process whose unit merges the streams — by name, at declaration time, with `combinedLog` given as
where the patterns belong — rather than redirected into the merged text behind the declaration's
back. The pattern floor moved with it: at least one pattern is required across the pair, not in
`errorLog` specifically, because for a merged process that field must be empty. A runtime-error
refusal quotes the line it matched, bounded, so the reader sees what was matched and not only which
pattern matched. A pattern that must stay general while one known line is harmless is narrowed
with `errorLogExclusions` or `combinedLogExclusions`: a line an exclusion matches is not a match of
that field's patterns, every other line is read as before, and an exclusion for a field with no
pattern is refused as `runtime-error-exclusion-narrows-nothing`.

Every successful `host-apps-log-slice/v1` binds the exact active identity, release SHA and catalog
revision to an opaque `hal1_*` cursor. The token contains only random capability bytes; its durable
owner state keeps the journal cursor or file inode/offset under the fixed apps state root for 15
minutes. `--cursor` resumes only when identity, release and declared source still match. Rotation,
truncation, journal cursor loss and identity/source changes are typed `gap`; an unknown cursor or
unreadable active source is typed `unavailable`; a retained cursor past its deadline is typed
`expired`. Callers restart without a cursor after a gap and can never use cursor contents to select
or reconstruct a source.

`apps failures <selector>` is the durable historical complement to the current snapshot. The host
installer ships a private versioned `event-capture` executable, and boot reconciliation owns one
fixed systemd drop-in per active catalog unit. Its privileged, failure-ignored `ExecStopPost`
captures `$SERVICE_RESULT`, `$EXIT_CODE`, `$EXIT_STATUS`, `$INVOCATION_ID` and the engine-provided
`$DEVKIT_RELEASE_SHA` before automatic restart; `ExecStartPost` records the next invocation. The helper
does not accept a unit, path, journal cursor or command. It resolves its fixed full selector through
the host catalog and verifies the bounded immutable runtime manifest for the exact release SHA.
Duplicate callbacks collapse to one digest-derived event identity.

The same convergent package installer compiles one physical `stitchdevkit-node` multi-call binary,
creates the fixed node release observation, receipt, log and operator paths as symlinks to it,
atomically advances the immutable version root and publishes their existing host command names.
Dispatch uses the kernel invocation name (with a portable argv fallback), not a caller argument.
The install receipt names physical path/digest/bytes, the complete logical command map and command
count; all logical paths resolve to one inode and one page-cache identity. The release package still
declares its public bin entrypoints, so package invocation and installed node invocation keep the
same contracts.

`host-app-failure-event-slice/v1` returns ordered `host-app-failure-event/v1` records for only the
selected current active identity and release. Each record binds catalog revision/digest, stable
identity, release SHA, unit-binding digest, systemd invocation id, occurrence time and a typed kind:
`oom-kill`, `terminal-failure`, `new-invocation` or `unverifiable`. The append journal retains two
bounded fsynced segments. A successful slice is capped at 1,000 events/1 MiB and advances an opaque
durable `haf1_*` cursor valid for 30 days. Pruned evidence, corrupt evidence, release/catalog lineage
changes, unknown cursors and expiry remain distinct typed outcomes. Current snapshot state is never
rewritten from historical evidence.

A poll that learned nothing costs the node nothing. A read presenting a live cursor that delivers no
events returns the same cursor: the lineage checks already proved identity, release and catalog
revision unchanged, so the position the caller holds is still the position. The cursor is rotated
once it passes half its life, because a faithful poller must never watch its own cursor expire under
it. Dead cursors are deleted by the age of their directory entry — a cursor is written once with
`O_EXCL` and never rewritten, so the entry's own timestamp is its issuance and the stored `expiresAt`
is that timestamp plus a constant — and the pass runs on a schedule (at most once a minute, or every
256 issues, whichever comes first) rather than on every read. Between passes the directory may hold
up to 256 entries beyond its 10,000-file cap; the cap is hygiene, not safety. This is the repair of a
measured defect: reading every retained cursor to learn a timestamp it already carried cost a
read-only service 5h15m of CPU in 21h25m of life, 87% of it inside `futex` with four
garbage-collection helper threads, because the directory sat pinned at the cap and each issue read,
parsed and schema-checked ten thousand files. One pass over ten thousand cursors costs 481 ms of
reading-and-parsing against 202 ms of entry reads, and a quiet poll now costs neither.

Target logs and operation logs answer different questions and are addressed differently. `logs` is
addressed by `operationId` + `actionId` and tells what one command did. `target-logs` is addressed by
`definitionId` + `actionId` + a channel and tells what the service itself writes — it writes always, not
only when it was touched, so the address of a live log is the target, not the run.

The channels are declared by the node, not guessed by the consumer, and declared at two levels. The kind
names the **possible** set in `capabilities.drivers[].streams` — read the same way `restart` is read from
`capabilities.operations`. A concrete target names the **actual** set when read: pm2 and launchd
usually write `out` and `err` as two independent files without a shared clock, and stitching them by time
without a shared time would be an invented order — but pm2 accepts one path for both streams, and such a
target has one `combined` channel, not two. A node that answered "pm2 means out and err" would serve the
same file twice: a person would see every line twice and decide the service is talkative.
So a request for a channel the target does not have gets `unsupported` with the named `availableStreams` —
the panel learns the truth with one read instead of a guess by kind.

A stream page carries `redaction: { declaredNames, appliedValues }`, because "there is redaction"
reads as "the stream is safe", while it means "exactly what the operator declared was cut out". On a live
service this difference turned out not to be theoretical: a token lay in the service's own stdout 26 times
with an empty `envAllowlist`, that is, the mechanism worked and had nothing to cut. Zero is a legitimate
value and an honest signal. Only numbers are served: a secret's name is a hint about the secret.

The boundary of the mechanism, named directly because it is easy to read wider than it is: redaction
protects secrets known to the NODE, not secrets known to the service. The list is built from the values of
the node's environment variables by the names from the action's `envAllowlist`, and a service that keeps a
key in its own `.env` and reads it itself at startup does not tell the node these values — declaring the
name gives `{declaredNames: 1, appliedValues: 0}`, that is, the honest signal "nothing applied" and no
protection. The resident's agent carries only the node's environment variables (socket paths); the
service's token is not in its environment and cannot be. A good signal and poor protection are different
things, and
they must not be confused: for such a service the only real protection is not to print the secret, and it
is fixed in the service, not by the node profile and not by this mechanism.

### Following a log

A panel that shows a live log subscribes to it. The node reads the log when it changes and at no other
time, so an open panel over a quiet service costs neither calls nor reads.

| Log | Operation | Client | Frame |
|---|---|---|---|
| A declared target | `target-logs-follow` of the runtime owner | `followTargetLogs(definitionId, actionId, stream, options)` of `createRuntimeOwnerWireClient` | `runtime-target-log-slice/v1` |
| A target the node only sees | the same | `followObservedTargetLogs(observationId, stream, options)` | the same |
| A managed application, a dev stand or a quick run | `host-apps-log-follow` of the node observation service | `followHostAppsLogs({ client, target, app, lines, cursor })` of `stitchdevkit/release/read-only/wire-client` | `host-apps-log-slice/v1` |

Each call returns `{ frames, close }`. A frame is exactly what the one-shot read of the same log answers,
and the one-shot reads stay as they are.

- **The first frame comes at once**, the newest page or what follows the cursor that was passed. It is
  sent also without lines, because it carries the cursor. After it a frame means new lines or something to
  say instead of them.
- **What wakes the reader.** A file is watched by the system. The journal of a unit is waited on by one
  `journalctl --follow` of that unit, so what other units write wakes nobody. A container is waited on by
  `logs --follow`, and by its next start once it has stopped. A log written without a stop is read four
  times a second at most.
- **A replaced or shortened source** is said as `truncated`, and the frames go on from its new beginning.
  A declared file that is not there yet is `not-found` once, and is waited for.
- **A line of a file longer than the page** comes in parts, each as a line of its own, and a secret is
  never divided between two parts. The end of a line that is still being written waits for its newline.
- **Whose log it is** stays checked. A release that replaces a managed application wakes the reader as a
  line does, and the reader answers `gap`.
- **Last frames** are `observation-expired`, `unsupported` and a target the node does not have, and for an
  application `gap`, `expired` and `unavailable`. Read again without a cursor, or list the targets again. A
  sighting is asked only when the stream opens and may expire while it is read.
- **Ten minutes at most.** The node ends a stream by itself with an ordinary end. Open the next one with
  the last cursor, which is still kept then: what was written in between comes in its first frame.
- **Eight subscriptions for one caller, sixteen for the node**, both kinds together. One more is refused
  with `LOG_FOLLOW_CALLER_LIMIT` (429) or `LOG_FOLLOW_NODE_LIMIT` (503).

A node with an earlier DevKit refuses the operation as one its descriptor does not declare, and the
one-shot read is what it has.

The node's capabilities are read tolerantly to unknown KEYS and strictly to unknown VALUES. The node and
the consumer are updated on different clocks, so an additive field must cost the reader that field and
nothing more: strict parsing of an answer with a new field would reject the whole answer, and the panel
would show "unavailable" about a node that answers every request. The dropped keys are named in one
notice, because a silently vanished capability sends the
operator looking for a breakage in the node.

A page has two entries, and the default is named explicitly. Without `from` the read goes from the
BEGINNING of the source — that is what "read a log" means, and it must not be changed under existing
calls. For a panel the right entry is different: `from: 'end'` returns the last page, because a person
opens logs to see what is happening NOW. The price of the wrong entry: a page is bounded by a ceiling, so
on a large file the first page shows the distant past, and getting to today takes several presses. In
addition, every answer carries `tailCursor` — the position of the end, not
the content: a reader that needs only what is new gets by with one call instead of walking the history,
and on a quiet service such a cursor honestly returns an empty page. Asking for both `after` and
`from: 'end'` is forbidden: two starts in one request are a caller error, not a question of priority to be
decided silently.

The cursor is opaque and carries the source identity (device, inode) together with the offset, because
the offset is not enough: a log file rotates, the name stays, the file behind it changes. Replacement of
the source answers `truncated` with the first available cursor, as does truncation in place; an empty page
means exactly "nothing new". A reader that got an empty page instead of `truncated` would draw a
conclusion about the service from a fact about the log. An unfinished line waits for its newline rather
than arriving torn. A page is bounded by bytes and lines, and every line passes the same redaction with
the same declared list of secrets as the operation log. The access asked for is the same as for the other
operations on the target: a log often carries more than a button.

`apps restart` resolves exactly one active target, rechecks the catalog revision and holds the
per-project manifest registry lease across the final active-release check and bounded mutation.
Systemd requires its manifest-declared boot probe, uses `systemctl restart` and polls that probe;
PM2 requires a verified immutable process binding, uses the declared bounded control adapter and
polls the exact replacement instance. The event journal records intent, mutation, readiness where
the contract supplies it, and the terminal outcome as distinct phases; a timeout is the typed
non-success `not-ready/readiness-timeout`, never `restarted`. A
concurrent retirement or activation therefore wins before the restart or waits until it completes;
it cannot race through a check-then-act gap.
Manager invocation and readiness share one finite cancellation scope. Cancelling an accepted
invocation ends observation and cleans up its child; it does not undo an accepted restart.

PM2 retirement holds the runtime-manifest registry lease and catalog lock, verifies the active
artifact and exact target binding, and reads all declared scopes before choosing an instance.
It repeats the instance, binding, catalog and manifest revision fences before `pm2 delete <id>`
in the chosen scope. A failed or partial read, ambiguous binding, foreign UID or changed instance
refuses deletion. Post-delete readback must prove that neither the selected id nor its replacement
name remains in that scope; an equal name in another home cannot satisfy or invalidate this proof.

Command routing, the default `list` route, exact positionals, `-f` alias, generated help, validated
emission and exit policy are declared through `stitchkit/cli`. Non-streaming output is buffered
until its typed emission validates; the host-owned TTY redraw and bounded follow stream remain
streaming presentation handlers behind the same descriptor. The compiled installer bundles this
CLI runtime and does not resolve packages from the production host.

## What the node can say about itself

There were two things the node knew and could not say, and both had to be explained in correspondence —
that is, the answer settled with the consumer, not in what the consumer reads.

`node-observation-sources-read` answers which journals the node watches and **by which of the two
sources**. The sources do not add up but displace each other: an accepted checkpoint enters the
list only while the catalog does not name the deployment, and as soon as it does, the checkpoint is
extinguished to `accepted=false`. Both states are healthy, and the transition between them happens
without any action of the deployment, which is why from outside it reads as observation being switched
off. The same command names the node's topic and its kind:
`episodic` — the publisher exists exactly for the duration of a release run, so silence is the state of
rest, not a refusal.

`node-abandoned-runs` closes a run whose process has ceased to exist. The cleanup is invoked by a command
rather than living inside the run: the record of a dead run is removed without a new release, including on
a deployment that no longer releases. The command belongs to the node surface, not to the engine, for a
second reason as well: the engine arrives vendored inside the consumer, so on a node with an old vendored
engine there would be no cleanup. `--dry-run` shows what would be closed without touching anything;
`--deployment` narrows it to one deployment; a live run is never closed — the same pid is checked as in
the ordinary cleanup.

### Where the node declares this service

The descriptor and the binding are put into the service root **of the platform the node stands on**:
`hostAppsPlatformPaths({...}).serviceRoot` — on Linux this is `/usr/local/lib/stitchdevkit/services`,
on macOS `.../Library/Application Support/StitchDevKit/apps/services`. Both halves of the pair
are published in this order: first the descriptor, then the binding, because the wire agent rejects
a binding whose descriptor names another service.

Two rules hold this place, and both cost dearly when they are missing.

**The platform path is asked for, not written as a literal.** A literal gives a refusal that is correct
and uninformative: the agent does not know such a service and refuses before sending the request
(`delivery: "not-dispatched"`), so the node is shown as `unknown` beside those that answered, and the
cause looks like a network one.

**A service is two files or none.** The descriptor is published under the same condition as the binding:
if the profile does not declare the service, no file remains, including a descriptor put there by a
previous version. Half a service — a descriptor without a binding — presents the service to everyone who
reads the directory by eye or compares NAMES, and does not present it to the agent that must deliver the
call. For the same reason the check of the platform set compares completeness, not names: matching names
are a statement that the service is mentioned, not that it exists.

**The service is declared by the node profile, not by the platform.** `observationService` and
`runtimeOwnerService` come as an installation input or an already written profile; the list of callers is
names on somebody's fleet, so the node names it, and the package decides only what each of them is
allowed. The capability `declared-node-observation` is declared by the presence of a declaration: a
capability that nothing can serve is a promise the caller learns about only after the request. And the
node says so with a CAUSE, not with emptiness: the plane's manifest carries `undeclared` — one record per
undeclared service, and each names the profile field to be added. Without this an undeclared service looks
exactly like a broken installation, and the reader goes off to reinstall instead of adding four
lines.

**A new node takes its readers and its release topic from one file.** Give every node of a fleet the same one,
and its releases are read and heard from its first install:

```bash
devkit apps-install --node-id node-alpha --node-observation-declaration /absolute/observation.json
```

```json
{
  "schema": "node-observation-install/v1",
  "observationService": {
    "nodeConfigFile": "/etc/wire/node.json",
    "callers": ["reader-one", "reader-two"]
  },
  "releaseLifecycle": {
    "topic": "release.{nodeId}.lifecycle",
    "transport": { "kind": "stitchwire-events/v1", "socketPath": "/run/wire/agent.sock" }
  }
}
```

The installer writes both halves into the profile, with the name of the node in place of `{nodeId}`, and an
update without the file keeps them. A file without `{nodeId}` in the topic, without readers or with one half
only is refused before anything is written. The Wire owner still grants the node the service name and the
right to publish on its topic.

**Node state read through a polled lane requires TWO measurements with an interval longer than the
polling period.** The lane is refreshed once every 300 s, so the first frame right after installation is
the past, and reading it as an answer is wrong in BOTH directions: an intermediate frame is as easily taken
for a refusal as for a success, and which of the two directions comes out depends on what stood before,
not on what was done. One measurement here is not more cautious than two; it simply does not measure.

**The absence of a field in the manifest is read together with the `engineVersion` lying beside it.**
"There is no field and the version is ≥ the one where the field appeared" means "nothing to report"; "there
is no field and the version is lower" means "the node cannot do this". Without the version the absence is
ambiguous, and that is exactly why the field is not written empty: an empty value would claim that the
question was asked, and would take away the reader's ability to distinguish these two cases.

**After a profile edit the declaration is made by `node-service-declare`, not by reinstallation.** The
installation is keyed by version: with an unchanged version it answers `current` and publishes nothing,
so a service added to the profile does not appear on the node by itself. This is not a defect of the
installation and not a reason to trick it — a profile edit has its own command, and it answers what
exactly it declared and where that is listed.
The rule is written down because without it the operator reaches the right command by trial and error, and
trial and error in this place is just as likely to change the node's state the wrong way.

### The service of an application or a stand

Operation names in the node policy follow the Wire contract: lowercase, digits, dot,
hyphen and underscore; the first position is lowercase or a digit. For example,
`campaign.send` and `1.status` are allowed, `campaignSend` is refused before publication.

An application and a stand (a PM2 process, a manual launch) serve their own Wire service with the same two
files, and they are put in place by one command for each direction:

```text
node-service-declare --service <name> --descriptor <file> --socket <path> --endpoint-path <path> [--check]
node-service-withdraw --service <name> [--socket <path>] [--check]
```

A stand whose service is provided by a package with `stitchdevkit.wireService` in `package.json` (a kit)
is declared with one command instead of `--service`, `--descriptor` and `--endpoint-path`:

```text
node-service-declare --kit <package> --project <id> [--from <directory>] [--descriptor-root <directory>] [--socket <path>] [--check]
```

The service is `<id>.<serviceSuffix>`, the endpoint comes from the kit manifest. The command reads the kit
from `<from>/node_modules` (by default the current directory), runs the kit's descriptor command, writes
`<descriptor-root>/.wire/<service>.json` and declares it by the node policy just like the explicit form.
The socket is `--socket` or the variable named by the manifest's `socketEnvironment`, the same one the
stand receives. The kit description: `packages/sdk/release/README.md`.

The descriptor, the socket and the endpoint path come from the application; **the application does not
name its callers.** The node assembles them from the `wireServices` section of the node profile. A sample
`systemd` node profile (a development stand), in full; it is read by `HostAppsProfileSchema`, and
`test/the-host-apps-sample-profile-parses.test.ts` takes this block from the document and parses it
with that schema:

```json host-apps-profile-sample
{
  "schema": "host-apps-profile/v1",
  "mode": "systemd",
  "nodeId": "example-node",
  "environment": "development",
  "stateRoot": "/var/lib/stitchdevkit/apps",
  "wireServices": {
    "nodeConfigFile": "/etc/wire/node.json",
    "namespaces": ["example-app."],
    "ceiling": { "maxInflight": 8, "requestBytes": 1048576, "responseBytes": 1048576, "timeoutMs": 30000 },
    "policies": [
      { "service": "*.campaigns", "readers": ["reader-node"],
        "writers": [{ "caller": "operator-node", "operations": ["send"] }] }
    ]
  }
}
```

The profile belongs to the node operator: `nodeId` and `stateRoot` are the operator's; the profile reads
the other fields strictly (an unknown key is a refusal). Keep `stateRoot` short: the service socket path
is it plus about 40 bytes, and Wire accepts a socket path of no more than 103 characters
(`binding.socketPath: Too big` is the sign of a long root).

- **The agent.** The status asks this node's Wire agent (the process that loads declarations) which
  declarations it accepted. The profile already names its socket in `releaseLifecycleTransport.socketPath`;
  there is no second field for the same socket, because the profile is read strictly by the engine of
  every project on the node. Without the transport the agent state is `unknown`, no service counts as
  loaded, and the PM2 health check refuses.
- **Callers: the name.** A caller is a Wire node id, lowercase Latin letters and digits with a hyphen, no
  longer than 32 characters. One rule for the profile, for the node's own services and for assembling the
  declaration; the same caller with the same scope twice is the refusal `wire-service-caller-duplicate`
  before the write.
- **The name.** A service must lie under one of the `namespaces` the fleet issued to the node; a policy
  pattern is dot-separated labels, where `*` replaces exactly one label. Exactly one policy matches a
  service: none is the refusal `wire-service-policy-absent`, more than one is
  `wire-service-policy-ambiguous`. A service without callers and a service for everyone are never
  declared.
- **Callers.** `readers` get `service-read` (all `read` operations of the descriptor, named by the service
  owner). `writers` get `operation` only on the listed operations with `effect: write`; an operation
  that is not in the descriptor as `write` is the refusal `wire-service-write-operation-unknown`, not a
  right to an empty place. Writing is allowed to nobody by default. The declaration contains no caller
  that is not in the profile.
- **Declaration.** Every publisher (application policy, observation, runtime owner,
  consumer-update authority) runs the finished document through the Wire client's
  `parseServiceDeclaration` before writing any file, and that is the same function the agent parses the
  file with. A refusal is `wire-declaration-refused` with the client's cause
  (`binding.endpointPath: …`, `binding.socketPath: …`), and the descriptor, declaration and listing stay as
  they were. The descriptor is read by the client's `ServiceDescriptorSchema`, so the operation path gets
  the same rule as the endpoint: it starts with `/`, is no longer than 512 characters, has no `.`/`..`
  segments, no `//` and no trailing `/`; a `.` inside a segment is allowed (`/v1/a.b`), the root `/` is
  rejected, `/wire` is accepted. DevKit has no copy of these rules of its own.
- **Limits.** The agent checks Wire's limit values for `maxInflight`, bytes and time itself at load time
  and names them in `agentDetail`; the node's `ceiling` cannot be higher than them, and the profile schema
  bounds it by the client's `SERVICE_MAX_*` constants: `timeoutMs` no more than 30000, `maxInflight` no
  more than 32, request and response no more than 1 MiB; a profile with a larger value is not read. The
  binding's `limits` are the largest values over the descriptor's operations, `maxInflight` comes from the
  descriptor, so a service with 350 KiB requests gets the limit it needs, and a small one a small one. A
  value above the node's `ceiling` is the refusal `wire-service-above-node-ceiling` naming the figure, not
  a truncation.
- **The socket.** The directory and the socket are private, without group and other permissions, with one
  owner; a live listener is confirmed by a connection without application bytes. CLI/systemd and PM2 use
  one check. An unsafe path gets `wire-service-socket-not-private`, a leftover inode without a
  listener `wire-service-socket-stale`, an unavailable check `wire-service-socket-unavailable`.
  `--wait-socket-ms` waits only for a missing listener; the expiry is
  `wire-service-socket-timeout`. Any refusal happens before the declaration is written. `--check` waits for
  the same thing: a listening private socket (0600 in a 0700 directory), so the service must be started
  before the check, and the `--check` refusal says so in words.
- **A long socket path.** The socket path is the profile's `stateRoot` plus about 40 bytes, and Wire
  rejects one longer than 103 characters with the refusal
  `wire-declaration-refused … binding.socketPath: Too big`; the refusal also names the action:
  a shorter `stateRoot` (or node installation root). `wire-service-socket-path-too-long` answers the same.
- **Order and repetition.** First the descriptor, then the declaration, then a line in
  `services.descriptors` of the node's Wire configuration; declaring the same again writes nothing into the
  files the agent watches. Withdrawal goes in the reverse order — from the configuration, then the files —
  and for an undeclared service answers `not-published`. A node without a `wireServices` section answers
  `not-declared` and writes nothing. Every action appends a line to `wire-service-journal.jsonl` beside the
  profile's state root.

The paths are taken from `hostAppsPlatformPaths`, so the same code keeps the service directory on Darwin under Application Support.

**A managed `systemd` release.** The application declares services in `runtime.wireServices[]` of the
release declaration: `id` (the service name), `descriptor` (a JSON file of the release belonging to one of
the `outputs`), `endpointPath`, `socketEnvironment` (the name of the variable through which the
application learns the socket path) and `role`, when there are several roles. The application names
neither callers nor the socket path. The revision's unit gets:

- `RuntimeDirectory=gw-<digest unit>` and `RuntimeDirectoryMode=0700`: a private directory of the unit's
  user for sockets (the socket name is a digest of the service name, because a unix socket path is
  limited, and a service name is not);
- `Environment=<socketEnvironment>=<socket path>`: the application reads only the environment;
- `ExecStartPost=+node-service-declare … --wait-socket-ms 30000`: the service is declared when the
  application listens; a unit whose application did not open the socket does not start, rather than
  publishing a service nobody serves;
- `ExecStopPost=-+node-service-withdraw … --socket <socket path>`: the service is withdrawn when it stops
  for any reason.

Both commands are fenced by the unit's socket: the declaration is replaced or withdrawn only while it is
bound to this socket, so the unit will not overwrite or withdraw a service another owner published
(`wire-service-binding-changed`). The socket is one for the unit's whole life, while every revision has its
own descriptor, so replacing the previous revision of the same unit passes, and a foreign binding does
not. A PM2 generation also names the endpoint and the descriptor digest in the fence. An operator can
withdraw a foreign binding: `node-service-withdraw` without `--socket` withdraws what is declared, and
`--check` answers `would-withdraw` or `not-published` without changing anything.

The descriptor is taken from the revision's tree, so a rollback to the previous revision declares its
descriptor, and the service directory holds the previous revision's bytes. Services enter the unit's
digest only for applications that declared them.

**What is visible.** `node-wire-service-status` (read-only, part of the remote reader's command list)
is called without arguments and prints one JSON line about all services of the node; a service is chosen
from the answer, not by an option. `--help` prints the call form; any argument is refused with this same
help and code 2, like the other `stitchdevkit-node` commands. For every service under the node's namespace
the command gives four different facts, and only one of them speaks about loading:

- `descriptor: present | absent` and `inNodeConfig: true | false | null` (whether the declaration file
  stands in `services.descriptors` of the Wire configuration; `null` means the configuration cannot be
  read) say where the agent will look for the files, not whether it accepted them;
- `agent: loaded | invalid | missing | refused | absent | unknown` is the agent's own answer from its
  `status()` for this file. `loaded` means the agent accepted the declaration. `invalid` and `missing` are
  the file's states at the agent, `refused` means the agent rejected the declaration before loading (for
  example, outside the namespaces issued to the node), `absent` means the agent does not list the file,
  `unknown` means the agent cannot be asked (the profile does not name
  `releaseLifecycleTransport.socketPath` or the agent did not answer).
  `agentDetail` is the agent's cause verbatim or the reason it was not asked;
- `socket: listening | absent | stale | not-private | unavailable`. `listening` confirms a connection
  without an application request within 500 ms; `stale` means a connection refusal at an existing inode,
  `unavailable` an undetermined outcome with `socketReason`. A missing file is `absent`; unsafe
  permissions, ownership or a symlink are `not-private`;
- `callers` is the number of admitted callers.

The agent re-reads the bound files every 5 seconds, so a just-written service stays `absent` or as before
for a short while. The PM2 health check after activation waits for `loaded` for up to 7.5 seconds and then
refuses with `wire-service-publication-unhealthy` with the agent's cause; `unknown`, `invalid`, `missing`,
`refused` and `absent` do not count as health. The connection status does not prove application readiness
or the caller's rights.
The `node-service-declare` answer `published` means that DevKit wrote the files and the configuration line,
not that the agent loaded them.

Declare/withdraw preserve the order and values of the existing keys of the Wire configuration. The cycle
returns the original canonical bytes when `services.descriptors` exists; arbitrary JSON formatting
is not preserved. If there was no section, the created empty list remains. A no-op does not write the file;
CAS, mode, ownership and symlink resolution are provided by the same configuration writer.

## Binding a machine to a signed origin

The installation reports `originBinding` **always**, whether it was bound or not. The reason: the profile
that binds the machine to a signed origin does not exist without a call to the writer, and then every
consumer resolves from the public mirror by default, although the canon calls the mirror a witness. A
mechanism nobody calls is indistinguishable from a missing one, so the binding state is always visible.

`--origin-root` and `--trust-key` are given together or not at all: an origin without the key by which it
is trusted is not a binding but a path. A binding to an unreadable key is rejected before the write — it
would give exactly the `corrupt` state in which the machine does not update at all, which is worse than
the unbound state the operator was trying to leave. A bound machine also reports the current channel
version of its origin, so a replica frozen a year ago names itself rather than looking as if it works.

The binding is rejected if the store offers a version **lower** than the one the machine is now
installing; `--allow-behind-origin` is for an operator who wants that. The case the check closes: a
structurally complete store, honestly signed with the same key, but behind what already runs on the node.
It would pass any check, and every consumer on that machine after the binding would resolve the stale
version as the authority — formally correct, which is what makes it dangerous rather than merely wrong. The
comparison is with the version being installed, not with a declared threshold: this is a fact the machine
already has, it needs no setup, and it is exactly the number the operator would compare by hand.

The binding line carries the store's freshness: the role (source or replica), the channel revision and, if
the head has not moved for longer than the declared window, a direct "looks abandoned".

## Updating the node surface

The operator uses [`devkit update`](./node-update.md): one command with progress and a check of the
installed version and of its own services. The delivery source is declared once in HostAppsProfile;
the DevKit binding keeps the authority of signature verification. The facade, the technical protocol and
the timer share an owning service, node admission and the installer transaction.

Without the timer nothing on the node would notice a release: the boot unit `Type=oneshot` reconciles the
**targets**, not the surface version, and between boots the node executes none of our code at all. Every
release would then require a manual installation on every node.

`node-surface-update` is the command that closes this. It resolves **the machine's own signed
authority**, compares the offered version with the installed one and installs the difference: it
materializes the suite from the origin's verified objects and runs the installer lying inside that
version — that is, the code installing a version is always its own. This is the same recipe the operator
performed by hand; an update path different from the installation path is a second path nobody walks.

Three rules hold its shape:

- **The source is only the machine's authority.** An unbound node takes nothing from the public mirror:
  it reports `unbound` and changes nothing. Making the witness the source of updates for the fleet is
  exactly the inversion the architecture exists to prevent.
- **It does not move backwards.** An authority offering less than what is installed gives `origin-behind` —
  a named state, not an installation. An installer that exited with zero and did not move the surface
  counts as a failure: the subprocess exit code is the weakest evidence on this path; reading the link
  back decides.
- **It can be stopped.** `--hold "<reason>"` pins the node, `--unhold` releases it; the hold outlives the
  process, because a node whose version cannot be pinned for the time of an incident investigation is a
  node nobody can reason about.

Reading the hold distinguishes absence from refusal. Only FILE_NOT_FOUND means absence;
invalid JSON/schema, unsafe links, a FIFO, an oversized or unreadable file yield unavailable before
materialize/apply. NodeSurfaceHoldReadError keeps the internal cause and a typed code.
An explicit `--unhold` may delete a malformed regular file only with a proven owner and an
unchanged inode; a directory, a symlink and unknown ownership are not removed automatically.

A timer wakes up, not a daemon: `stitchdevkit-apps-update.timer` beside the boot unit, with
`RandomizedDelaySec`, so that the fleet does not compile the same surface in the same second, and
`Persistent=true`, so that a node that was off catches up after boot. When the installer activates
systemd on a Linux host (`targetRoot === '/'` or `activateSystemd: true`), it explicitly starts
`stitchdevkit-apps-update.timer` after `daemon-reload`, proves `ActiveState=active` fail-closed
(`node-update-timer-activation-failed`), records the active systemd scheduler in the install
receipt (`updateScheduler`), and stops a newly created timer before unlinking it if a fresh
install rolls back. `TimeoutStartSec` is raised:
compiling fifteen binaries on a small node takes minutes, and the systemd default would kill it halfway,
reporting a failure that did not happen. The timer is installed independently of the binding, so a later
binding starts working without reinstalling the surface. And independently of the profile: the timer is
not tied to `systemd`, because a node on transitional PM2 runs on top of real systemd, and tying it to the
mode would leave such a node without updates. The timer belongs to the platform, not to how the node
supervises what runs on it: its surface does not become foreign because its deployments belong to PM2.

A machine configures its signed public release source without reinstallation via
`devkit source --github-releases <owner/repo>`, after which `devkit update` and the scheduled timer
verify `SHA256SUMS` + `SHA256SUMS.sig` and upgrade the node surface in place.

`node-plane-read` reports the lag beside which build the node carries, so "the node is eight
minors behind" is visible from an ordinary read, not from comparing `ls` on two machines.

## Installed generations

Installation compiles every node command into `<libraryRoot>/<version>/` and switches `current` and
the `/usr/local/bin` symlinks onto it. It used to stop there, which made growth unbounded by
construction: nothing anywhere removed a generation, and a generation grew from 182 MB to 1.3 GB
over the versions. A production node reached twenty of them — 14 GB — while its disk stood at 98%,
and the way anybody found out was `df`.

The library is now brought down to a declared number of generations after the symlinks have been
switched, never before: a reclaim that ran first would spend the node's rollback to buy room for an
install that may still fail. The number is the node's to declare (`retainedNodeSurfaces`, three by
default) for the same reason the port quarantine and the run envelope are — a package cannot know
how much room the machine it installs onto has to spare.

Three rules hold the removal in place. The active generation is protected by what `current` points
at rather than by having sorted to the top, so a node running a rolled-back version keeps the
version it is actually running. Ordering is by version rather than by the string it is spelled with,
because `0.9.0` outranks `0.10.0` lexicographically and does not by version. And anything that is
not a version directory is left alone: a library root is somebody's filesystem, and an installer
that tidies beyond its own naming is one nobody can predict.

The install receipt names the generations it gave back and what they cost. A silent removal is no
better than the silent accumulation it replaces.

## Boot reconciliation

The suite carries one platform-aware host installer. On Linux it atomically publishes a versioned
compiled `apps` binary, switches `/usr/local/bin/apps`, and for `systemd` enables the root-owned
`stitchdevkit-apps-reconcile.service` oneshot. The same version directory contains the private
terminal-event capture helper and an atomic `current` link used only by engine-owned drop-ins. The
previous versioned binary remains available for rollback. Before unit publication it creates and
fsyncs `/var/lib/stitchdevkit/apps` as a root-owned
`0751` state root. Non-root observers can traverse to immutable bindings and their group-scoped
sockets, while listing and writing remain restricted. Private catalogs retain `0640` and private
owner directories retain `0750`; traversal grants no access to their contents. User-owned state
retains `0750`. The unit's fixed `ReadWritePaths` namespace remains unchanged. Reinstall and
upgrade change neither retained catalog/events/receipts nor their identities.

On macOS the same installer is user-owned: it publishes versioned bytes beneath
`~/Library/Application Support/StitchDevKit/apps`, switches `~/.local/bin/apps` and writes the fixed
transitional profile. A node without `runtimeOwnerService` remains explicitly undeclared and gets
no LaunchAgent. With an operator-authored declaration, the installer publishes
`com.stitchdevkit.runtime-owner`, replaces it in the current user's `launchd` domain and reports
`active` only after the manager exposes a running PID and the exact versioned program path; a staged
root stops at `projected`. Linux development nodes may explicitly install
`--profile pm2`; the installer removes only its own obsolete reconcile unit/link and
retains operator state. The compiled binary resolves its installer-owned adjacent profile link,
never a CLI-selected config path.

`launchctl print` contains nested coalition records with their own `state`. Activation reads only
the top-level service record, so `resource coalition { state = active }` cannot overwrite the
service's `running` state; top-level state, exact program and positive PID must all agree.

`--exposure-addresses /absolute/declaration.json` installs the node's strict
`public`/`tailnet`/`localhost` address map. The map may exist without `routes.includeRoot`: it lets
runtime open produce server-derived URLs but grants no authority over nginx files. Reinstallation
preserves the declaration unless the operator supplies a replacement.

The Linux node-surface rollout invokes the same installer after switching immutable suite bytes.
If the preserved transitional profile sits beside a populated catalog and no explicit profile mode
was requested, the rollout performs the bounded catalog adoption described above, reloads the
resident reader and proves that reader executes the new immutable version. An explicit transitional
installation remains an operator choice, but doctor evidence still exposes any resulting catalog
bypass instead of masking it as healthy.

At boot, `apps reconcile` first converges exact active-catalog lifecycle drop-ins and reloads
systemd only when their bytes changed. It then starts only `continuous` systemd targets with additive operator boot
evidence. Before start it proves the unit fragment digest, exact release executable and working
directory, engine-owned environment file, `MemoryMax`, CPU quota and any declared managed policy:
equal `MemoryHigh`, zero swap, bounded tasks, OOM/kill behavior and restart condition/delay. It then runs the declared
bounded boot probe (`http`, `application-state`, or `process`) and writes `host-apps-reconcile-receipt/v1`.
For `application-state` probes on targets declaring `stateExporter`, readiness strictly requires valid
published application state; for `process` probes — and for historical sealed manifests whose
`application-state` probe targets a unit with no declared `stateExporter` — readiness verifies that
the systemd unit is `active`/`running`. Historical manifests without this contract remain visible
but are never started or restarted.

### Application-state projection boundary

In `host-apps-snapshot/v3`, `row.application` distinguishes declared exporters from targets that do
not declare application-state export without changing the strict row schema:

- Target with a sealed `managedApplicationRuntime` passport and a declared `stateExporter`:
  `row.application` is always present — either `state.status: 'observed'` with the validated
  snapshot, or `state.status: 'unknown'` with an explicit exporter failure reason (`missing`,
  `invalid`, `oversized`, `identity-mismatch`, `unavailable`).
- Target covered by a sealed `managedApplicationRuntime` passport without a `stateExporter` (the
  primary role without `stateExporter`, or any secondary systemd role listed in
  `passport.declaration.roles`): `row.application` is present with the sealed passport digest and
  `state: { status: 'unknown', reason: 'not-declared' }`.
- Target with no `managedApplicationRuntime` passport (low-level release targets, `static` targets,
  `dev-stand` and `quick-run` rows, and unreadable or orphaned rows): `row.application` is absent
  (`undefined`); no synthetic passport digest is fabricated. Unreadable manifests always emit
  `contract: 'unsupported'`, `outcome: 'degraded'`, and an entry in `snapshot.errors`. This
  degradation is deliberate and scoped: every healthy deployment in the node catalog continues to
  be read and reported in `snapshot.rows`, while `snapshot.errors` names only the affected
  deployment and its exact refusal (`corrupt-registry`, `digest-mismatch`, etc.), so downstream
  readers must not treat a single deployment error as an unreadable node catalog.

Reconcile treats a runtime root as read-only observed state. It uses the bounded double-read
inventory reader and never takes a lock, creates a directory or replaces a file below the declared
root; its only write is `last-reconcile.json` inside the profile's owner state root. Missing active
authority is `active-manifest-missing`; corrupt, changing, missing, invalid, digest-mismatched and
oversized runtime evidence remain distinct receipt outcomes. The systemd unit therefore keeps
`ProtectSystem=strict` and needs only `/var/lib/stitchdevkit/apps` in `ReadWritePaths`.

## Deployment identity cutover

Renaming a product is an owner-state transaction, not a sequence of JSON edits. The preview input
is a strict `host-apps-identity-cutover-request/v1` document:

```json
{
  "schema": "host-apps-identity-cutover-request/v1",
  "sourceIdentity": {
    "schemaVersion": 1,
    "projectId": "legacy-product",
    "deploymentId": "primary",
    "environment": "production"
  },
  "targetRuntimeRoot": "/srv/current-product",
  "targetReleaseSha": "0123456789abcdef0123456789abcdef01234567",
  "expectedCatalogRevision": 12
}
```

The target root's `current` link must serve that exact release, whose sealed runtime manifest owns
the new identity, repository, targets and routes. Preview reads catalog, root ownership, port
reservations and active runtime authority, refuses conflicts before mutation, and returns a digest:

```bash
apps identity-cutover-preview /absolute/preview-request.json --json
```

Execution takes the same fields plus a UUID `requestId` and the returned
`expectedPreviewDigest`:

```bash
apps identity-cutover-execute /absolute/execute-request.json --json
```

One commit replaces the deployment identity in catalog, root ownership, every reservation and the
active manifest registry. The catalog keeps retained release continuity and adds the serving target
release with its own targets. A stale revision/digest refuses before mutation; repeating a request
returns the original durable receipt; a write failure restores every pre-cutover file before
returning `failed/rolled-back`. Neither command creates the old runtime root.

### Releases from before the cutover

A cutover renames the deployment, not its history. Each retained release is an immutable root
whose sealed runtime manifest, process names and operator bindings are the ones it was built with;
rewriting their catalog rows to the new names would make the catalog describe bytes that do not
exist, and activating such a root would bring the old names back. So the contract is that a release
sealed under another identity **cannot be rolled back to**, and every surface says so:

- the preview lists them as `target.releasesBeforeCutover`, before anything is executed;
- the catalog keeps their rows and marks each with `identity` — the identity it was sealed under,
  written only when it is not the deployment's own;
- `rollback` refuses one with `rollback-target-identity-differs`, judging by the sealed manifest of
  the release serving now. The operator command decides before the target's runner starts, because
  that runner carries the engine of the target's own release, which predates the rule; the engine
  asks the same question again for every rollback it runs itself, such as recovery after a failed
  activation;
- `apps doctor` names them in `releasesNotRollbackable` with reason
  `sealed-under-another-identity`. The status stays `ok`: the state is declared, a refused
  rollback names it, and retention removes those roots on its own schedule.

The release root is the fact and the mark is its record. A node cut over before the mark existed
reads the same answer from the manifests, and its next release registration writes the marks.

Reversing a cutover is a cutover in the other direction, not a rollback. First make `current` serve
a retained release whose manifest carries the previous identity — ordinary `rollback` refuses that
by the rule above, so this switch is the deliberate first step of the reversal. Then prepare the
reverse request with the committed target as `sourceIdentity`, that serving root/release as the
target and the current catalog revision; run a fresh preview and execute its digest. The same
transaction and rollback guarantees apply in reverse, and the marks move with it: the release that
becomes the target loses its mark, the ones sealed under the abandoned identity gain one.

## Migration

A transitional PM2 profile is a development-node observation/control adapter, never production
authority. Production cutover is complete only after the systemd bindings,
resource limits, exact release descriptors and probes are declared, a release has registered the
host catalog entry, the standalone installation receipt exists, and a reconciliation receipt is
green. Removing the old process-manager state cannot remove an `apps` row because desired state is
manifest-owned.

A process that profile observes is named by the project its directory declares: the nearest
`.passport.json` above its `pm_cwd` gives `identity.project`, or the name part of `identity.repositoryId`
when the passport declares no project (`host-apps/pm2/passport-project.ts`). Every process of one project
then carries one `projectId` and is told apart by its `targetId`, which names the PM2 daemon that holds
it and its number there (`pm2-<scope digest>-<pm_id>`): a node may run several daemons, and one project
held by two of them under the same number is two targets. A process whose directory has no readable
passport keeps the digest of its name and scope as its project (`pm2-<digest>`) and its bare number as
its target (`pm2-<pm_id>`): a guessed project is worse than none. A process PM2 holds and does not run is `stopped`; `missing` stays the answer
for a process the manager does not hold.

A node meeting a machine that was already running imports what it finds:
`importDeploymentPlacements` writes the roots and ports of live placements into the registries exactly as
they are. It moves nothing — no restart, no relocation, no rewritten port — and a second run writes
nothing at all. Without it every existing placement is unowned as far as the registry is concerned,
so the allocator is free to hand a running deployment's port to a new one: the quiet failure reservations
exist to prevent, arriving through the door marked "migration". A port another deployment holds is
refused by name rather than taken.

Moving one deployment between adapters is `changeDeploymentAdapter`, a durable checkpointed operation in the
retirement order — route down, stop, start, route up, register — with one difference at the end. It
is meant to leave the deployment serving, so a failure after the route came down is compensated in
reverse rather than left where it stopped, and every compensation is attempted even when an earlier
one failed: a deployment left stopped with its route down is the worst available outcome. The record
names the step it stopped at and whether the deployment went back the way it was found. It names exactly
one deployment, and touches only that one.

`portQuarantineMs` in the profile says how long this node holds a freed port. Installation copies it
into the node's reservation registry, where the issuer reads it. How long a stale mapping survives
depends on the caches in front of this machine, so the single number that used to be compiled into
generic code was a guess about somebody else's network. A node that declares none keeps the default.

`pm2Command` names where PM2 is, when a bare name would not find it. A node whose PM2 comes from a
version manager was previously unobservable: the operator resolved the bare name against the bounded
system path, found nothing, and reported `unavailable` about processes that were running perfectly
well.

## The face of a deployment

`apps list --json` and `host-apps-snapshot` through the Unix socket and HTTP return in a row a
`presentation` from the passport of the deployment's active release
(`<runtimeRoot>/releases/<sha>/.passport.json`, section `presentation`):
`{ icon: string | null, asset: … | null }`. `asset` is `{ status: 'available', sha256,
bytes, mediaType }` (`image/png`, `image/jpeg`, `image/webp`, `image/svg+xml`, `image/avif`) or
`{ status: 'unavailable', reason }`, when the node cannot serve the declared picture or read the
release passport: `asset-missing`, `asset-outside-root`, `asset-not-a-file`, `hard-linked` (a file
with a second hard link not accounted for by its own `<runtimeRoot>/build-workspace/` companion),
`asset-too-large` (larger than 256 KiB), `asset-content-mismatch`, `asset-unreadable`,
`passport-unreadable`.
The picture is checked by the same function as the passport in Quality (`readProjectPresentationAsset`).
A release with no `.passport.json` (`ENOENT`), a passport without a `presentation` section, a
presentation declaring only `shortName` (no `icon` or `asset`), and a row of another release leave
the field absent. When `.passport.json` exists and is refused (external hard link, symlinked
directory or file, corrupt JSON, invalid `presentation` section), the row carries
`{ icon: null, asset: { status: 'unavailable', reason } }` (`hard-linked` or `passport-unreadable`)
rather than collapsing the refusal to absent. A release whose `.passport.json` or picture has
`nlink === 2` with the sole second link at the matching anchored path inside
`<runtimeRoot>/build-workspace/` is accepted and served. The same rules apply to PM2 deployments in
the catalog. A `mode: pm2` profile observes processes directly and returns rows without
`presentation`.

The snapshot reads the face once per active deployment, using the same index its rows are taken from.
A change of the face changes the conditional-read revision. The reading account needs access
to the release tree. Calls of `apps list` use a single format without a `--presentation` flag.
The updater from 0.279.0 reads the plane, the freshness and the outcome of the candidate's snapshot.
Clients that check rows strictly use the contract with an optional `presentation`.

The CLI and the SDK request `acceptGzip: true` for the resident snapshot. An answer above 1 MiB over HTTP
or 4 MiB over Unix may arrive as `host-apps-snapshot-gzip/v1`. The SDK restores the full
`result` field, including the conditional-read data, within 8 MiB after decompression. A request without
`acceptGzip` gets ordinary JSON. If adding `presentation` takes it beyond the frame limit,
a client of the previous version gets all rows with the previous set of fields. If this answer does not
fit either, the resident returns `response-oversized`.

`apps asset <sha256>` serves the bytes of the picture a row names, as
`host-apps-presentation-asset/v1` with `base64` and `mediaType`. The same result in `response.result`
is returned by the local resident on the call
`nodeReadRequest({ operation: 'host-apps-presentation-asset-read', sha256 })`
through `stitchdevkit/release/read-only` (`createNodeReadOnlyClient` and `createLocalResidentNodeReadDelivery`).
The node declares the operation in `nodePlane.capabilities`. The local request accepts only a SHA-256
as the file selector. The picture ceiling is 256 KiB in a JSON frame of up to 4 MiB.

Both picture-serving entries re-check the active catalog and re-read the chosen file. The resident shares
a catalog pass between the requests it accepted before the pass began. New requests wait for
the next pass. A repeat of the same `requestId` shares the running read or gets the
saved answer. Another request with the same `requestId` gets `request-id-conflict`.
A digest that the active release does not name gives `presentation-asset-unknown` (CLI code 2). If the
file changed between the choice and the re-read, the result is `presentation-asset-unavailable` with a
cause or `presentation-asset-digest-mismatch` (CLI code 1). Reading the passport and the picture holds the
directory descriptors until the check completes. A registered `runtimeRoot` may be a
symbolic link. The `releases` and `releases/<sha>` directories inside its physical path must
be real directories. An SVG is shown as a separate picture.

## What the node owns beside the processes

`apps` names the machine first — which is the one question a header exists to answer, and the one a
person reading two terminals could not answer from it — and then shows what the node owns apart from
the process rows:

- **Tombstones.** A retired deployment used to vanish from the snapshot, so "removed on purpose" and
  "never existed" looked identical. A tombstone names the deployment, the reason, when it finished and
  which ports it gave back; a retirement that stopped part-way says which step it stopped at, which
  is also the instruction for finishing it.
- **Quarantined ports.** A freed port waits before it can be issued again, so that a new deployment does
  not inherit a neighbour's cached mapping. Quarantined and free used to look the same.
- **Certificates.** Only the ones worth reading: expiring, expired, unreadable. A valid certificate
  says nothing, because a line that always appears is a line nobody reads.

All four facts already existed in their own registries, and in nothing a person runs. A registry
that is right and unreadable is wrong at the moment somebody needs it.

A damaged retirement record is skipped rather than guessed at: it is not evidence that a deployment was
retired, and inventing a tombstone from it would be worse than the gap.

### A deployment the machine ran before the registry

`deployment-register --runtime-root <path>` enters into the catalog what `current` points to, and together
with it records **ownership**: the deployment root, and with `--ports NAME=8080,OTHER=9090` the ports too.
The second half had no entry point at all: `importDeploymentPlacements` was implemented, covered and
exported, and called from nowhere — one reference in the whole tree, a re-export. On a machine with a
history every deployment was nobody's for the registry, while the registry is declared the only authority
over who owns which port: the allocator was entitled to give a live process's port to a new one. From
outside this looked like four readers answering `revision: 0` with empty arrays on a node with five
running deployments — that is, like "this node cannot answer".

The ports are named by the operator, not discovered by the node. A socket scan is not evidence of
ownership — it is exactly the inference the registry exists to replace — and an environment file with
real values belongs to the project, not to the machine. The node records what it was told and refuses if
the registry already says otherwise; the refusal stops the whole registration, because a catalog row
beside a rejected ownership claim is two answers to one question.

Empty registry answers now name what fills them: the route, the publication and the database are written
by the release of the deployment that declared them, and port ownership is entered by
`deployment-register`. Emptiness and ignorance must be different answers.
