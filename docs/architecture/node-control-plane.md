---
title: Symmetric node control plane
description: Canonical model for node-local releases, immutable serving, environment placement, routing inventory and federated operator actions.
type: architecture
status: active
created: 2026-08-23
updated: 2026-12-30 14:13 +04:00
---

# Symmetric node control plane

## Runtime attribution and installation coverage

`observed-targets` remains one read-only endpoint. For every process `attribution`
reports `declared`, `repository`, `unknown`, `conflict`, `platform` or `third-party`, the identity and the provenance.
A working-tree action declares `project.repository`, `project.identity` (deployment/environment)
and, when present, `project.releaseSha`; the role is taken from the action. An atomic systemd target gets
the repository/identity/target role and the registered SHA from the deployment catalog. This SHA is
a declaration, not proof that the observed process executes exactly it.

The link is built by exact scoped runtime coordinates. A matching PM2 name or container alias
with another manager's record gives no product owner. An atomic PM2 target from the deployment catalog
is matched only when PM2 itself reports this target's `processName` for the process and the working
directory is strictly inside the `runtimeRoot` of the same deployment; this is evidence of enumeration inside
the owner, and the page does not publish it. A name without a directory, the same name in a working tree or a
neighbouring root stay unknown; PM2 enumeration requires a declared `observedScopes.pm2`. An incomplete
declaration on its own stays unknown;
different product claims give a conflict without choosing the first. Attribution does not change the action's
`ownership` and creates no control grant. The contracts are in `contract/runtime-attribution.ts`,
the projectors in `runtime/target/attribution`.

The reader checks version 1 and the shared portable identity through
`PassportRepositoryIdentitySchema` from `stitchdevkit/primitives`. The full check of layout/rules/domain
belongs to Quality and is not performed by the installed node.

If there is no unambiguous product claim, the nearest `.passport.json` of the actual cwd (or the compose
cwd, or the program's when there is no cwd) gives `repository`: the `repository.identity` field carries the
repositoryId and the optional project/productName/supersededBy, `repository.root` the real
directory, the provenance `repository-passport`. `product` stays null: the passport does not declare a
deploymentId, an environment, a process role or a grant. The Git origin does not replace the passport; a
copy without `.git` is allowed. A nested `.git` without its own passport stops the search. A symlink cwd
is resolved to the actual directory, a passport symlink is forbidden; the file is limited to 1 MiB, the search
to 64 ancestors, and the cache lives for one request. A read error is a `repositoryFinding`, not the absence of a
target. The provenance of an incomplete runtime definition or catalog is kept together with the
passport and does not hinder the `repository` status. The presence of provenance does not declare a product;
the passport does not fill in missing fields of the declaration and does not create its checks.
An explicit declaration and a conflict keep their precedence; `matchesDeclaration: false` shows a
repositoryId divergence. OS/vendor evidence is not overridden by the passport.

Systemd reports WorkingDirectory and ExecStart; launchd the working directory and the program.
For a direct launch by a known interpreter the absolute script argument is taken, but not the
value of an arbitrary flag or an inline shell command. A process/shell that the manager does not
enumerate stays outside this observation: this attribution creates no general process scanner.

A product's installer declares its external units itself, on the node, with the command
`node-unit-declare --declaration <file>` (`--check` answers without writing, `--remove <repositoryId>`
revokes everything). A `node-unit-declaration/v1` file names the `repositoryId`, the `identity` and a list
`{ target, role }` with exact systemd or launchd coordinates; a `name@.service` template covers
each of its instances. The node keeps the declaration in `<stateRoot>/unit-declarations/`, one file per
repository, outside the surface version, so it survives a reinstallation. A declared unit is
attributed `declared` with the provenance `installation-declaration` (`unit:<repositoryId>/<role>`).
The declaration is attribution only: it creates no runtime definition, `desired`, drop-in or grant, and
retirement does not read it. Two repositories on one unit are a `conflict`. DevKit's own installer
declares in this way the units it wrote (reconcile, update, resident read; on macOS the runtime owner
LaunchAgent), the publication observer template `stitchdevkit-publication-candidate@.service`, if the
operator has put its unit file on the node, and revokes the declaration if there is nothing to declare.

The same declaration declares a working tree's PM2 process — a dev stand that is routinely recreated with
`pm2 delete` + `pm2 start` and thereby changes its `pmId`. A record `{ process: { manager: "pm2",
managerScope, osUid, name, workingDirectory }, role }` matches a PM2 target of the same `PM2_HOME` and
uid if PM2 reports this name and a working directory in the declared directory or below; `pmId` does not
take part. The same name from another directory or another `PM2_HOME`, like a process without a directory,
stays unknown. The provenance is `process:<repositoryId>/<role>`. As for units, this is only
attribution: neither control of the process nor a `runtime-edit` grant.

A container is declared the same way, by what survives recreation: `{ container: { engine,
managerScope, name?, compose?: { workingDirectory, service? } }, role }`. `containerId` does not
take part. A match is the same engine and scope, plus the container name and/or the compose project
directory (the `com.docker.compose.project.working_dir` label in the declared directory or below) and, if
named, the compose service; if both are named, both must match. A record with neither a name nor a project is
rejected: an engine on its own is all of its containers. The driver reads the labels with the same
`ps --all`, and the page does not publish them. The provenance is `container:<repositoryId>/<role>`.

A transient systemd unit started at runtime (for example via `systemd-run`, where each run gets a fresh
suffix such as a PID) is declared by the fourth shape: `{ transient: { kind: "systemd", domain: "system", osUid: null,
unitPrefix, slice?, programRoot?, workingDirectory? }, role }`. The node lists transient units of its system
manager only, so a user-manager declaration is refused when written rather than left `unknown`. It matches
only when systemd itself reports `Transient=yes`, the unit name starts with `unitPrefix` (complete `.service` and
`.socket` names are rejected as prefixes), and every declared boundary holds. At least one boundary (`slice`,
`programRoot` or `workingDirectory`) is required beside `unitPrefix`: a bare prefix can hide unrelated
transient runs, and because `system.slice` is systemd's default system slice, `slice` is best paired with
`programRoot` or `workingDirectory` or a dedicated slice. `programRoot` and `workingDirectory` reject `/`
and `..` segments and match by path boundary; every `Exec*` command of the unit (including `ExecCondition`)
must lie inside `programRoot`, and an interpreted script trusts an interpreter outside `programRoot` only
when the OS package database owns that interpreter binary. Any unparseable `Exec*` line fails closed. The
transient evidence stays internal to attribution and is not published on `ObservedTargetsPage`. The
provenance is `transient:<repositoryId>/<role>`.

`platform` is a target nobody claimed and whose definition the OS installed. For systemd the driver
learns the unit files, transient state, slice, working directory and commands with one batched
`systemctl show` (`Id`, `FragmentPath`, `PIDFile`, `WorkingDirectory`, `Transient`, `Slice`, `ExecCondition`
and all `ExecStart*`/`ExecReload`/`ExecStop*`) and asks whose the relevant files are with one
`dpkg-query -S`; on a merged-/usr node the path `/usr/lib/...` is also asked as `/lib/...`, because
dpkg keeps the variant the package shipped. For launchd the proof is a plist
`/System/Library/Launch{Daemons,Agents}/<label>.plist` on the sealed system volume.
`attribution.platform` carries `evidence`, `packages` and `path`.

A unit without a package file gets a proof by what it does. A non-transient unit from `/run/systemd` (not
`/run/systemd/transient`) is written at boot by a generator — netplan puts
`netplan-ovs-cleanup.service` there this way; it is `dpkg-runtime-unit` if every program and every absolute
argument of its commands is a package file, with the same single `dpkg-query -S`. A script outside a package,
an unparseable command line or `Transient=yes` (`systemd-run`) leave it unknown unless a declaration claims
it. A `pm2 startup` unit is `pm2-startup` if its `PIDFile` is
the `pm2.pid` of a PM2 home from `observedScopes.pm2` and it runs `pm2 resurrect`; a PM2 module is
`pm2-module` if PM2 marks it as a module (`pmx_module`) and the program lies in `modules/` of that
home. For a launchd job whose plist was not found by label, the driver asks
`launchctl print <domain>/<label>`: a plist (`path`) on the system volume or, without a plist, a program
on it (`/System`, `/usr` except `/usr/local`, `/bin`, `/sbin`, `/Library/Apple`) is
`macos-system-volume`; without a plist and with a program inside a `.app` outside the volume, it is a job
created for an application a person opened, `macos-application` with the `bundle id` and the bundle path,
not a pid from the label. A job from a plist outside the system volume is not platform — see `third-party`
below. A name is not proof: a unit put by hand into a system directory stays
`unknown`. Any product declaration is stronger than a platform proof; a failure of either of the two
questions removes only the proof, not the enumeration.

`third-party` is foreign software installed by the node operator: an application agent from
`/Library/LaunchAgents`, Postgres from Homebrew, a vendor container, a tunnel. This is background load that
coverage shows, but not a gap in project declarations, which `unknown` is. `attribution.thirdParty` carries
`evidence`, `vendor`, `product`, `path`, `teamId`, `declaredBy`. Two paths:

- **An operator declaration** — `node-third-party-declaration/v1` with the same command
  `node-unit-declare --declaration <file>`: `{ declaredBy, software: [{ vendor, product, units }] }`,
  where `units` are the same four forms as for projects (`target`, `process`, `container`, `transient`), with the same
  matching. It is kept in `<stateRoot>/third-party-declarations/`, one file per `declaredBy`;
  `--remove-third-party <declaredBy>` revokes it. Evidence `operator-declaration`, provenance
  `third-party:<declaredBy>/<vendor>/<product>`. Two operators naming one unit as different software are a
  `conflict`.
- **A proof without a declaration** (macOS): the program of a launchd job lies in a `.app` bundle outside
  the system volume, and the bundle's `codesign -dv` shows a certificate `Developer ID Application:
  <vendor> (<team>)` with the same `TeamIdentifier` — `macos-signed-bundle`, the product is the signature
  identifier. The signature is read once per bundle and version (`Info.plist`). A program that through
  `realpath` leads into a keg `…/Cellar/<formula>/<version>/` with `INSTALL_RECEIPT.json` is
  `homebrew-formula`. An ad-hoc or unsigned bundle and an App Store signature do not name a vendor.

The order: a product claim → an operator declaration → a third-party software proof → platform.

Checks are declared by the same owner: working-tree `action.project.checks`, atomic
`runtimeManifest.targets[].checks`. A reference contains the exact `service`, `nodeId`, `checkId`,
`key`, `keyKind` (`plain` / `sha256`). A singleton has `key: ""`; a key hidden by the provider
is passed as an already issued SHA256, not computed from the subject or the hostname. For example:

```json
{"service":"example.observation","nodeId":"node-alpha","checkId":"service-ready","key":"","keyKind":"plain"}
```

`RuntimeCheckReferenceSchema` lives in `contract/runtime-check-reference`; `attributeRuntimeCheck` from
`runtime/target/attribution` matches the full tuple against `attribution.checks`.
Two product owners of one reference give a conflict. This is an owner declaration, not a second registry
in the UI: the absence of a reference stays unknown; the host/subject/process are not guessed.

`installation` on the same page contains a bounded read-only inventory and the coverage of each scope.
System timers are read from systemd; running/stopped containers stay in the existing container
driver. User/root cron is read only from `profile.inventory.cronFiles` / `cronDirectories`.
The digest of each entry is returned, not the command or the environment. Fragment directories are taken
from the read-only `fragmentDirectories` and the explicit routing includeRoot; config contents are not served.
`databaseInstances` are only declared installation identities: without connecting to the database,
credentials, confirmation of a process or a claim about the completeness of the host inventory.

Product claims for these unmanaged resources are declared in `inventory.declarations` by exact
`kind`, `scope`, `key`. The controller (`cron`, `systemd`, `nginx`, a DB controller) and the product owner
are different fields. These sightings are always external-managed, including with a known product owner.
A missing read scope is `undeclared`, an error `unavailable`, a limit `truncated`, DB metadata
`declaration-only`. None of these outcomes means an empty host. Local user systemd managers
are read only for `timerUsers`, each under a separate scope `user:<account>`; an unavailable manager
returns unavailable. Without the list, user coverage stays undeclared. The Nginx write boundary and collision
checks do not change: a read-only fragment scope does not provide includeRoot and does not allow a takeover of
sites-enabled.

## One node model

A machine has a stable `nodeId` and a revisioned capability set. It is never intrinsically a
source or target. The project environment and its placement decide what a release invocation
does; hostnames, paths and session names do not.

## One lock primitive

Every node-local read–decide–write step serialises on one primitive: a kernel `flock` held on an
open file descriptor (`kernel-file-lock.ts`, Linux and Darwin). `withNodeStateLock` is that lock
under a node-scoped name (`<stateRoot>/locks/<name>.lock`, ten seconds of waiting by default); the
deploy lock, the observation index and journal locks, the durable publication records and the run
admission registry all take it, and there is no second token-lock, no `flock(1)` lock-holder child
and no per-use grace period.

The kernel drops the lock with the descriptor, so a writer that dies anywhere — between creating
the lock file and writing its trace line, mid-write, or long after — leaves nothing for the next
taker to judge: the file is not the lock, and what is written in it (empty, malformed, a token of
another protocol) blocks nobody. A lock made of a file or an owner record needs an age rule for
the file nobody owns, and every such rule either steals from a live writer or blocks forever.
The one line a holder writes is a trace of who last took the lock, shaped so nobody reads it as a
pid-file. A lock that must prove ownership across a process boundary (a token handed over) is a
different tool and no node mechanism needs it.

The lock file's mode is exactly `0640`: the holder sets it through its descriptor after opening, so
the creating process's umask (077 gives 0600) never shuts the group out of a lock it needs to take
read-only.

The primitive does not interoperate with a token lock on the same path. A process of a release
that took `locks/<name>.lock` as a token lock (O_EXCL create, reclaim of a dead pid, unlink on
release) and a `flock` taker are not excluded from each other while both live, and the token
holder's reclaim or release can unlink a file a `flock` taker holds. The node therefore never
lets the two generations act at once: the switch to a new generation waits for the previous one to
have no process of its own, except the [runs of its queue](#runs-pass-the-switch).

Which code takes which lock, and from which generation that code arrives:

| `locks/<name>.lock` | taken by | code comes from |
|---|---|---|
| `node-update` | `devkit update`, the scheduler, `devkit source` | node generation |
| `node-identity`, `node-capabilities` | node identity read/settle, installer | node generation |
| `node-plane` | node plane manifest publication | node generation |
| `identity-cutover`, `deployment-roots`, `deployment-reservations`, `deployment-databases`, `deployment-retirement` | `apps`, `deployment-register`, `deployment-retire`, reservation recovery | node generation |
| `consumer-update-issuer`, `<digest>.json` issuance | consumer update authority | node generation |
| `run-admissions` | run admission, the workload guard | node generation |
| `release-lifecycle-publisher` | release lifecycle notifier | node generation |
| `release-disk-<filesystem digest>` | the release engine (`engine/release-disk-reservation.ts`) | the consumer's own suite, executed on the node |

Only the last row can come from a generation the node does not control: a consumer release that
still runs a suite from before the kernel lock takes the same path with the older protocol, and
it holds it as long as that consumer releases, not only until the node's old processes exit.
Whether such a consumer exists is a fact about the consumers, not about the node, and it is
measured on each node, not read from the source.

At the generation switch, `devkit update` measures the processes of every generation
except the one it installs, judged by path, so a generation directory already reclaimed from disk
still counts: a process whose resolved executable (a replaced file counts) or any
argument lies in such a generation directory under the library root. The updater and its parents
are not counted, and neither is the main process of the resident read service, which the
installer stops and starts itself; a job that service started is counted. The runs of the node's
queue are not counted either ([below](#runs-pass-the-switch)). The measurement runs
before the candidate is built and again immediately before the switch, and waits up to sixty
seconds, polling twice a second, for those processes to leave. A process still alive at the
bound refuses the update with `node-update-previous-writers-alive: pids-<pid>-…` (the first
eight pids; the failure log carries every pid with its executable and arguments). A process
table that cannot be read refuses with `node-update-previous-writers-unmeasurable`: an unknown
state is not an empty one. Unmeasurable means the table itself: the process directory cannot be
listed, or the command line, status or cgroup of a listed process cannot be read. The executable
link of another user's process is closed to an updater that does not run as root; that process
stays in the table with an unknown executable and is judged by its command line alone, so such a
process whose command line names no generation path is not seen. A process hidden by a
restricted procfs mount is likewise not seen. Both refusals happen before the switch, change nothing on the node and
leave a retry free to proceed once the process is gone; the lock and admission rules are not
relaxed to get past them. Linux reads `/proc`; Darwin reads `ps` and takes the resident from its
launch agent. What stays with the operator: ending a long-lived process of a previous generation
that nothing else will end, and consumers whose suite is older than the node generation (the
last row above), which no step of the node's own update can drain.

### Runs pass the switch

A run that holds a place of the node or stands in line for one does not hold the update back, and
neither does anything it started. It goes on in the version it was started in and keeps its place in
the line.

- **Its version is no protocol of its own.** The queue is shared by every DevKit on the node, the
  versions the projects pin included. Those take the same kernel lock and write the same files, and the
  update never waited for them.
- **Its files stay.** A generation is not removed while a process runs from it
  (`host-apps/generation-in-use.ts`), so a run whose turn comes after the switch can start its guard.
- **Waiting for them would not end.** On a busy node the next run in line starts seconds after the one
  before it, so a moment without a run never comes.

A process is a run when the queue names it as a living holder or waiter, or when such a process
started it. A queue that cannot be read excuses nobody, and the refusal says so. A process of the
previous generation that no queue names is waited for as before.

Shell holders cannot call the kernel primitive: the remote repair and recovery scripts take the
deploy lock file with `flock(1)`, which is the same kernel lock, so the file name `.deploy.lock` is
a contract (`DEPLOY_LOCK_NAME`). The build-slot guard is itself a shell script and holds its slot
files (`build-resources/<class>-<slot>.lock`) the same way; no TypeScript code takes those.

The consumer-side fence of `stitchdevkit` (`file-fence.ts`, the release-origin channel lock) is
the same kernel `flock`, held by a child process. StitchKit's `withExclusiveLock` is a lock file with
an owner record: a dead owner is released only when it is provably dead on this machine, which needs
a readable machine identity, and on Darwin without the native addon it is never released; it also
needs hard links on the filesystem. The fence's test pins instant release when the holder's pipe
disappears, and a file lock and a kernel lock on one path do not exclude each other, so the fence
keeps the kernel lock.

## One release evidence lane per node

The host application catalog also selects release-observation sources. One node exporter merges
their retained owner journals into a durable derived lane, preserving the complete application
identity and original event while assigning a node cursor. This keeps transport/profile count
constant as applications are registered: consumers replay one fixed command and resolve only
opaque receipt/log references instead of receiving one runtime-root binding per project.

Catalog and application journals remain authoritative. The node lane owns ordering, checkpoints,
retention and delivery gaps but no release verdict, deploy mutation or placement decision. A lost
node index is rebuilt deterministically from retained registered evidence. A source gap remains a
sequenced typed boundary; a stale, corrupt, conflicting or unavailable application is never
projected as an empty node.

An unavailable historical control has an explicit `resolved-control` outcome only when its
checkpoint is inactive and unaccepted, its identity is absent from the current catalog, and the
same identity has a durable, completed retirement receipt with every retirement step. Catalog and
index are read under locks in catalog → index order. Mere absence or a temporary read failure never
proves retirement. An active or newly accepted source remains an `unavailable` barrier even with an
older retirement receipt.

Resolution carries the original `unavailable` status, `source-unavailable` reason, identity and
cursor, plus retirement revision, completion time and SHA-256 of the canonical receipt. It does
not edit the index or erase any event. The consumer durably records both refusal and resolution
before reading after `nextCursor`, which must equal exactly that control's cursor. A page never
jumps to the journal tail; events after the control retain their ordinary cursors and references.
Strict consumers adopt the exported schema before processing this outcome.

The lane has two sources, and this is not symmetry for the sake of symmetry. The catalog names the desired
state, and a deployment can get into it only after a **verified** release — so the first release of a new
application is not in the catalog while it runs, and never will be if it failed. A lane assembled from
the catalog alone made the first failure of every new application structurally invisible: three failed
attempts and one live unverified revision gave **zero** events, and the reader of the feed saw not
a failure but nothing — which reads as "there was no release". Observability that starts after success is
not observability.

So the node marks on its side that it **accepted an invocation**, at the same moment it writes the first
attempt into the application's journal. This is membership, not desired state: the record says "the node
watches this journal" and never "this deployment must run". As soon as the identity appears in the catalog,
the catalog governs from then on. An identity already bound to another runtime root is a conflict, and it
is reported, not resolved: two roots for one identity are exactly what the lane exists to
report.

The path to the lane is given to the engine, not searched for by it: `nodeObservationStateRoot` comes in the
options, and ambient resolution by the node profile lives in the CLI — where the command really runs on the
node it speaks about. A run that is not a node registers nothing, instead of
writing itself into the registry of whatever machine it happened to execute on.

### The lane state has two writers on different clocks

The consumer writes the lane with the engine vendored into its own release runner; the node reads it with
the installed surface. Nothing makes the two move together, and one **added**
field on the new side was a fatal parse on the old one. Measured on a live node: one project
was released with a newer suite, the shared index got one key, and every read of the lane — for
every application on that node, including those that were never updated — failed with a raw `ZodError`
inside the owner's own command. The lane was not degraded but dead; the panel that
shows release evidence showed emptiness for a day without a single indication why.

So an unknown key is **data about the writer, not a defect**. The read passes without it and
says where it was: `state-newer-than-reader` names the condition, and the list of keys names what
this reader is too old to carry. The tolerance ends at unknown keys: a wrong *value*
remains a hard refusal, because that is corruption, not a version gap, and that is exactly what the strict
schema exists for.

The keys are dropped, not carried over: a write-back keeps what this reader understands.
That is honest behaviour and the reason the notice is needed at all — the operator learns that the
state has a newer writer, instead of discovering a silently vanished field.

Git remains source history. A signed origin carries immutable source/suite bytes. The executor
node owns install, build, database preflight, activation and verification because only that node
can prove its runtime dependencies. Local, direct and Actions transports deliver the same intent
to the same lifecycle; they do not define different release semantics.

Secret values, database contents and mutable state never enter source or receipt identity.

## Declared node plane, not an assumed daemon

The installed surface publishes `node-plane-manifest/v1`. It binds node id, engine version,
canonical capability set, lifecycle topic, binding availability and the actual invocation/read planes in one digest-bound
monotonic record. The base plane is an on-demand multi-call executable plus batched manager RPC; a
resident read service is declared only on installations that actually own its systemd lifecycle.
Installed engine freshness is a separate
typed projection against the bound signed authority: `current | behind | ahead | unbound |
unavailable`. It is visibility only and cannot update the node.

The first optimization boundary is local. Atomic node documents are read without writer locks;
systemd and PM2 are sampled once per snapshot. A remote reader receives the owner snapshot/cursor
and durable owner journal through ordered transport. StitchWire `0.24.0` has accepted this boundary;
its audit does not provide a declared Unix proxy. Latest-wins delivery is live wake-up only and
never initial retention.

The gate is now measured: `63 822` accepted remote reads in an exact 24-hour window (`0.739/s`),
while the dominant process-free inventory read costs `0.193 ms` inside one process and `120—150 ms`
as an installed invocation. Linux therefore installs `resident-node-read/v1` at the fixed
`/run/stitchdevkit/node-read.sock`. The manifest's `residentRead.operations` vocabulary lists
`host-apps-snapshot`, `host-app-failure-read`, `node-targets-read`,
`node-release-observation-read`, `node-plane-read`, `node-release-receipt-read`,
`node-ports-read`, `node-routes-read`, `node-databases-read`,
`node-execution-capability-read` and `node-release-log-read`. `node-publications-read` was retired
in 0.313.0: its registry (`<stateRoot>/runtime/publications.json`) had no writer since the owner
transaction left, so it answered an empty list for every node; a caller that still asks gets
`unsupported-operation`. A node's publications are read from the publication journal
(`publication-runs/v2`) and from `releases.publications` in the snapshot.
The local-only `host-apps-presentation-asset-read` is advertised in `nodePlane.capabilities`.
New names can enter the latter while the preceding updater validates the nested operation vocabulary.
The socket bounds responses to 4 MiB and uses opaque request ids, bounded concurrency, replay and audit.
`node-plane-read` and `host-apps-snapshot` accept an opt-in `knownRevision` and answer
`full | unchanged` against a semantic revision bound to owner generation and caller; a request
without the field keeps its exact legacy answer. Equivalent
concurrent reads share one owner observation pass. Replay is bounded by 128 responses, 8 MiB and a
30-second lifetime; service metrics expose executions, replay/singleflight hits, evictions,
overloads and retained bytes without payloads. Installed commands prefer this authority and make
at most one direct owner read when the resident socket itself is absent. A typed resident refusal
or operation failure never becomes an empty snapshot. Direct transport proxying remains a
StitchWire boundary; caller paths, units, commands and shell fragments are absent in either design.

The same resident authority has a declared unary ingress, `stitchdevkit.node-observation`
revision `3`. One StitchKit contract defines its static POST routes, inputs, outputs and
request/deadline bounds. The owner projects the Wire descriptor from that contract with
`serviceDescriptorFromContract`; no second operation catalogue exists. Linux installation writes
the descriptor atomically to the root-owned stable file
`/usr/local/lib/stitchdevkit/services/stitchdevkit.node-observation.descriptor.json`, and beside it
the declaration `stitchdevkit.node-observation.json` that binds it. `node-plane-manifest/v1`
contains no descriptor body. The declaration binds the fixed Unix socket
`/run/stitchdevkit/wire/node-observation.sock` and ingress `/v1/node-observation`.

### A subscription to a worktree

The operations of this service are unary reads, questions with a last byte, except two streams:
`worktree-observe`, described here, and `host-apps-log-follow`
([Following a log](host-apps-operator.md#following-a-log)). `worktree-observe` exists because a consumer was paying for the
absence of one — to show a live checkout on a remote node it ran `ssh <node> bash -s`
every five seconds per open tree, walking `git ls-files` with a `stat` per file to
build a fingerprint. That is a process, a handshake and a walk of the whole tree, five
times a minute, to learn that nothing had changed.

The node holds the filesystem observer instead and answers on the event. A frame
carries the sequence, why it exists (`opened` for the first, `changed` after), the
changed paths, and a summary: head, branch, counts of change by kind, and a digest per
declared witness. The revision in the summary is a digest over exactly those facts
rather than over a walk of the tree — the fingerprint no longer has to *detect* the
change, because the observer does, so it only has to differ when the state does.

Observation bounds are declared rather than assumed:

- **Which trees.** The node profile names `observableWorktreeRoots`, and a requested
  root is resolved through symlinks and compared segment by segment before anything is
  watched. A path outside them is refused by name. Without this the operation would be
  the one raw directive in the whole contract: a consumer choosing an absolute path on
  somebody else's machine.
- **How many subscriptions.** Eight per caller and eight per node, reserved before
  asynchronous admission and released on abort, failure, expiry or iterator return,
  even when no frame was consumed. The descriptor admits 32 requests, so these eight and the
  sixteen followed logs a node holds at most leave eight slots for independent unary reads. The caller reaches the owner
  as `serviceCaller(request)` of the Wire client, which the ingress attaches to the request it
  builds from the envelope; a request that did not come through the ingress carries no caller,
  whatever headers it carries, and is refused, because a bound that cannot be attributed is not a
  bound.
- **How many watchers.** At most 1024 directories per subscription and 4096 native
  watchers per process, with at most 65536 entries in one discovery scan. Discovery
  uses synchronous directory enumeration per level and non-recursive watches; Git ignores
  prune generated/dependency trees, except parents of tracked files and explicitly
  requested witnesses. New directories and ignore/index changes trigger coalesced
  rescans, never idle polling. A rescan that starts to watch a directory names the files it
  already holds, because nothing told of their writes. Git queries have a 10-second/4-MiB bound and abort with
  the request. Directory budget or native watcher failure closes the whole partial
  set rather than serving an incomplete observation. A later subscription may recover;
  the owner does not retry an exhausted watcher in a loop.
- **How many paths per frame.** 256, with the count seen and a `changedPathsTruncated`
  flag beside them. A reader that counts or classifies the list is reading a sample the
  moment it is cut, so the frame says it was cut.
- **How long.** 30 seconds. The consumer resubscribes, and nothing is lost at the seam: the first frame of
  every subscription is `opened` and carries the whole summary, so a reader that
  reconnects is synchronised by the reconnection. The renewal walks nothing: a tree is
  watched once however many subscriptions read it, and its watch outlives the last one by
  60 seconds (`WORKTREE_WATCH_LINGER_MS`, twice the window), so the next subscription finds
  it and only reads the summary. A watch per subscription walked the whole tree on every
  renewal; measured on a node whose panel held eight trees, that was twenty-two walks a
  minute and a third of a core with nothing changing. A walk asks git for ignores once per
  level of the tree, not once per directory. The summary of a renewal walks nothing either:
  the watch counts the events it delivers and keeps the validated summary of its last read, which a
  renewal reuses while no event has arrived since and `HEAD` and the branch answer as before. For
  standard loose `.git/HEAD` and `refs/heads/<branch>` layouts (and detached `HEAD`), `HEAD` and the
  branch are read directly from disk without spawning `git`, falling back to `git rev-parse` /
  `git symbolic-ref` for packed refs, unborn branches, linked worktrees with `commondir` and
  reftables. It counts events as a subscriber reads them, so inside `.git`
  only the index and HEAD: a neighbour's `git status` takes `.git/index.lock` in every tree at
  once and drops it without writing the index. Without it the same panel's renewals asked
  `git status --untracked-files=all` sixteen to twenty-four times a minute of trees where
  nothing had moved, which was most of the resident read service's core. HEAD and the branch
  are asked on every read because a ref can move where the watch does not listen: a push into
  the checkout's branch writes only under `refs/heads`.

Two details are load-bearing and both were established by mutation rather than
reasoning. `.git` is ignored except `index` and `HEAD`, and git is run with
`GIT_OPTIONAL_LOCKS=0`: reading a tree whose index is stale makes git write inside the
tree being watched, so the observer would read its own reading as a change, forever.
Either cover alone closes it; removing both makes a still tree report change in 54 ms.
And the ingress writes a streaming response through instead of collecting it — the
buffered path that served every unary read turns a subscription into one silent wait
followed by every frame at once, which is not a slow stream but no stream at all.
Watcher failures are typed `WORKTREE_WATCH_UNAVAILABLE`/`WORKTREE_WATCH_LIMIT` errors;
the stream client propagates an error frame instead of treating it as a successful end.

A node announces `worktree-observation` in its capabilities only when its profile
declares a root. A consumer asks that question to decide whether to fall back to its own
polling, and announcing the capability on a node that would refuse every subscription
sends it to an operation that exists and says no.

The operation set moving is why the descriptor revision is `4`. The revision travels in
the envelope and the node's wire agent refuses a mismatch, so a caller built against `3`
is refused until it takes this suite — that is the one consumer-visible cost of adding
the operation, and it is paid once.

### The node declares its own service

A service used to exist only as a binding the wire owner wrote into every node's configuration, with
the callers in a fleet manifest. The node declares both itself now, and the fleet grants nothing but
a name prefix — which is why the name has a dot in it: a namespace is a prefix ending in one, and the
flat `devkit-node-observation` could be covered by no namespace at all. The prefix is `stitchdevkit.`
rather than `devkit.` because the grant belongs to the node, and the wider prefix would have let every
other project of the family serve under a namespace granted for this one.

Two documents, written in this order: the descriptor, then the declaration that names its path. The
wire agent refuses a binding whose descriptor names a different service, so a declaration listed
before its descriptor exists is a refusal on the node's next reload.

The caller list is node policy, declared in `observationService` in the node profile beside the
socket grants and the port quarantine. A caller is a name on somebody's fleet, and a list of them
compiled into a shipped package would be this package deciding who may read a machine it has never
seen. The node names the callers; the package decides what a caller may do, which is every operation
this service has and nothing else, because every one of them is a read. The node itself is always a
caller of a service it declares, by its `nodeId`: a program that reads the history of every node reads
that of its own the same way, and need not be named for it. A profile that declares none
publishes no declaration — installation still writes the descriptor, and any binding the wire owner
maintains keeps working.

Listing the declaration means adding its path to one array in the node's wire configuration, whose
location the profile names rather than this package guessing it. The rest of that document is read,
carried across and written back untouched, with its mode and ownership preserved and its path
resolved first: a rename over a symlink replaces the link with an ordinary file, and the
configuration the agent actually reads would keep the old bytes. Nothing is rewritten when nothing
changed, because the agent watches the file. A configuration the profile named and the installer
cannot read fails the installation: writing the declaration and leaving it unlisted would put a file
on the node that reads as present while nothing ever loads it.

Each declared service (node observation, runtime owner, consumer update authority) is served through the
Wire client's `createServiceIngress`, built from the service's own descriptor. The ingress answers HTTP 400
`{"error":"invalid-request"}`, without calling the owner, for another service or revision, an operation the
descriptor does not declare, a version other than 1, an extra field, a body that is not JSON, a caller name
the node could not have established and a payload above the operation's request limit; anything else
reaches the owner as `POST <operation path>` with the payload as its body and the node's cancellation as the
request signal. The listener only bounds the bytes it reads (HTTP 413 above its transport limit) and carries
them to the ingress; for node observation it also records every outcome, refused ones included, in the
resident audit journal with the fields a refusal cannot know left empty.

The resident process owns both local sockets; no second daemon or command adapter exists. The
strict ingress validates version, service, revision and outer operation before routing the bounded
JSON payload through the same StitchKit contract and resident admission/singleflight authority.
The transport-authenticated caller is recorded in typed audit. An owner `refused` or `unavailable`
result remains a successful domain response; malformed transport or contract input is an HTTP
failure. There is no collector, second journal, embedded descriptor or fallback reader.

Transport correlation and owner correlation are independent. An authenticated transport may assign
its own per-dispatch id for routing, cancellation and tracing; the owner request id travels inside
the opaque payload and is returned by the resident response. The outer operation is the authorized
selector and chooses its path from the generated descriptor. The payload contains owner correlation
and operation input only; it cannot select another operation. Canonical injected fetches forward
`service`, `revision`, outer `operation` and `payload` unchanged while owning their envelope id;
they never rewrite the owner response, retry an uncertain call or accept a mismatched owner id.

The supported composition uses the package entrypoint, not a copied decoder:

```ts
import { createNodeReadOnlyClient } from 'stitchdevkit/release/read-only';
import { createNodeObservationWireDelivery } from 'stitchdevkit/release/read-only/wire-client';

const observation = createNodeReadOnlyClient({
  delivery: createNodeObservationWireDelivery({ client: wire, target }),
  timeoutMs: 1000,
  maxResponseBytes: 65536,
});
```

`createNodeObservationWireDelivery` takes `onTrace` too. It is told how each call went on the wire, a
failed one as well: the trace id, the phases and who cancelled it. A program that keeps a journal of its
reads needs no delivery of its own for that.

The deadline bounds the whole client call, including waiting for the transport and checking the answer.
The timeout and byte budgets are positive finite safe integers. An already cancelled signal does not start
delivery; a late answer is not accepted and does not cause a retry. The client removes its listeners and timer
on completion. A non-cooperative transport may keep working after the client returns:
the physical stop of the transport is ensured by its owning adapter, not by a Promise race.

Delivery gets a separate parsed copy of the request. The private request keeps the original
`requestId` and `operation` for checking the answer: a change of the object inside the adapter does not change
the expected correlation and does not allow accepting another call's answer.

The Wire client owns its envelope id and returns the owner response unchanged. A transport rejection
before dispatch is a delivery failure; after dispatch, timeout or disconnect stays uncertain and is
never replayed automatically. An owner `refused` or `unavailable` response remains a typed owner
result. The descriptor file is installed on every owner node before StitchWire activates its
binding and grants.

`host-app-failure-read` accepts only an active-catalog selector, opaque cursor and bounded page
limit. It reads the existing durable failure journal rather than creating another event store and
returns the journal's `ok | gap | unavailable | expired` outcomes unchanged. An empty `ok` page
advances no fabricated recovery state; catalog/release lineage and retention loss remain explicit.

Linux node-surface installation is also the resident service activation transaction. Its unit names
the immutable version-root executable, installation performs `daemon-reload` and a service restart
before reclaiming any older generation, then verifies `/proc/<MainPID>/exe` against that exact
binary. A host-shaped staging root only projects the unit and never mutates the host manager.
Shutdown closes admission, all declared listeners, active and lingering worktree watches, and the
background event indexer together, aborts held HTTP request signals and resident lifetime reads,
and waits for their handler, scan, and stream cleanup, and for answers still owed on the local
socket, before emitting the terminal lifecycle line. A 250 ms connection grace releases incomplete
clients; SSE backpressure waits end on cancellation, error, or socket close; peer socket disconnect
errors (`EPIPE`, `ECONNRESET`) on local and HTTP listeners are absorbed on the peer socket rather
than turning into unhandled process exceptions.

Every resident lifecycle line (`serving`, `stopping`, `loop-stalled`, `stopped`, `stop-failed`,
`stop-overran`) is written synchronously so log order matches actual execution and exit status:
- Clean signal shutdown writes `stopped` (`exitCode: 0`) and exits 0.
- Losing a required socket, a failing `service.close()`, or an unexpected `uncaughtException` /
  `unhandledRejection` writes `stop-failed` (`exitCode: 1`, with `signal` and `reason`) instead of
  `stopped` and exits 1 (fatal errors exit immediately rather than deferring exit 1 to the next
  stop). Repeat `SIGTERM`/`SIGINT` signals during drain are latched so shutdown finishes cleanly.
Release observation, receipt and log reads on both ingresses and the local socket carry the
resident lifetime through queued catalog/index lock claims. The installer owns the catalog
lock while restarting the resident: an uncancelled read waiting for that lock would otherwise
make the installer wait for the resident and the resident wait for the installer. Cancellation
revokes waiting claims, not an action already writing under lock; its audit drains before exit.
Observed-target enumeration,
installation timer enumeration, signature reads and target log commands share the request's
cancellation, so they end with the 30-second unary bound the operation already declares as well
as with shutdown. A cancelled OS command group receives TERM; KILL follows only if a member is
still alive one second later, including helpers that hold output pipes. These groups belong to
the read, not to the applications it observes.

The hard stop bound is systemd's: the unit declares `TimeoutStopSec=10s`. The resident keeps a
watchdog under it so that what it does not know it holds is named before systemd has to kill it
(`node/resident/stop-bound.ts` holds both numbers). The watchdog allows 8 seconds, counted from the
earliest moment the signal can have arrived. A signal reaches JavaScript only when the main
loop is free: with Bun 1.4.2 neither a main-thread handler nor a Worker saw a SIGTERM sent
during a five-second busy loop until that loop ended. So the arrival is never observed. A 100 ms
loop clock (`node/resident/loop-clock.ts`) gives its floor: the last tick, or the start of a stall
that has just ended, because after a stall the tick runs before the signal handler. The
`stopping` line carries `signalLagMs`, a conservative estimate of the upper bound of that wait,
not the measured delivery time. Because a new signal may arrive after the stall has ended,
the watchdog retains at least two seconds from notice to drain owned work (or its full budget
when that budget is shorter). A stall longer than one second writes a `loop-stalled` line with
`stalledMs` when the loop recovers. On a development node,
systemd's `Stopping` and the resident's `stopping` were up to seven seconds apart.

A resident still alive when the watchdog fires writes one `stop-overran` lifecycle line and exits
with status 1. The line carries `phase`: `closing` when shutdown itself did not finish, `exiting`
when something outlived `stopped`. It also carries the requests still in flight per socket and,
on Linux, the unreaped children. The watchdog runs on the loop it guards. It cannot fire while
that loop is blocked again after `stopping`, so a loop blocked past the bound is still killed by
systemd. If it never recovers before SIGKILL, it cannot emit `loop-stalled`; that line records
delay, not the identity of a blocking operation. A clean stop never sees the watchdog: its timer and the
loop clock are unreferenced. `Failed to kill control group … Invalid argument` appears in
journald only on the SIGKILL path, once per kill, and is systemd's own report about the forced
kill, not a separate fault. Durable journal, cursor and audit state live outside every binary
generation and survive restarts.

The release gate proves the packaged form of that transaction before publication. A clean consumer
installs the packed host surface into an isolated root, starts the installed compiled resident
binary on that root's Unix sockets, and drives an allowed runtime definition through register,
search, review-only propose, start, side-effect-free transition preview, digest-bound stop,
streamed observation and remove with the public runtime-owner client. It
also proves that an ungranted target is refused without changing the catalog, then requires an empty
catalog and a clean service shutdown. This gate covers package contents, descriptor-bound unary and
stream delivery, compiled internal-runner dispatch and owner policy; broker discovery and macOS
LaunchAgent activation remain installed-node acceptance.

## Intent registries as data

The node has intent about four things — ports, routes, issued databases, desired targets — and
none of it could be read from outside except ports, whose command existed in the sources and
was installed nowhere. So a consumer obliged to answer "does the machine serve what it
must" kept the observed half and a **handwritten** declaration of the targets of a machine it does not
own.

Zero-input operations: `node-ports-read`, `node-routes-read`, `node-databases-read`,
`node-targets-read`. All of them return only intent. Observation is the
observer's question, and the point of recorded intent is precisely that now there is something to compare with.

They were commands until revision 3. A consumer authorized one name per read and started
a process for every question; now it authorizes the service, and the node declares the set of operations
its resident reader serves. Installed on the node remain only those reads that have no
contract operation.

Credentials do not cross the boundary. The database registry keeps issued values, so that asking twice
means asking once; the surface returns the declared names and the state, never the value.

### The product declares the port; the node reserves it

A role's port is declared in the product passport, beside the domain (`domain.sites[].port`, see
`passport.md`). At a release the node **reserves what is declared**: free — a registry entry; held by this
same placement (a re-release) — reuse; held by another deployment or an external occupant — a refusal
naming the holder, not issuing a neighbouring number. The allocator stays for roles the passport does not
place: previews, queues, everything the product did not speak about.

A route in the release configuration declares only the role — `{ id, targetId }` plus a path prefix, the
exposure and the certificate owner. Domains and upstream are not written into it: they are substituted by the
manifest materialization from the passport of the same commit and from the reservation. The listeners are
derived from the certificate owner: declared — 80 and 443, not declared — 80. The former fields `domains`,
`listeners`, `upstream` and `upstreamPortEnvironmentName` are declared always-absent and rejected by name,
with an indication of where the fact moved.

The passport is read from **the exact commit** (`git show <sha>:.passport.json`) before the release tree is
ready: the reservation happens before preparation, and reading the working tree would mean
releasing something other than what is committed. Materialization reads the prepared tree — the same bytes of
the same sha, one parser for both sources.

The project gate rejects a process that both declares `portEnv` and carries a port number in its
launch arguments: the argument takes precedence over the variable, so the registry would own one port while
the process listened on another — with everything reporting success.

### Reading the node's intent: there are no commands, there are operations

Port reservations, the route registry, issued databases and desired targets are read by **door operations**
(`node-ports-read`, `node-routes-read`, `node-databases-read`, `node-targets-read`), not by
installed commands: they were commands until revision 3 and were removed deliberately — a consumer
authorizes the service, not a name per process, and this package's test forbids returning them to the
installation. The node publishes the set of operations its resident reader serves; looking for a binary in
`/usr/local/bin` is pointless, and its absence does not mean the absence of the read.

### Routes lacked a registry, not a command

The node writes an nginx fragment rather than observing it — but the record of **what** it wrote
existed only as the return value of the render. From outside the node's own routes were exactly as
invisible as foreign ones. Installing a route now records it, retiring a deployment forgets
its routes, and both sides are fail-open: a registry able to bring down an activation is a reader
turned into an authority.

A corrupted registry refuses by name instead of being read as empty: an empty answer would make the
reader declare all server blocks of the machine foreign, that is, give exactly the opposite of the truth, and
the very alarm whose reliability the surface exists for would become false.

And an empty answer is ambiguous by itself, which was measured on a production node: there is no registry
at all, the catalog has two declared routes, and the machine has handwritten server blocks. So
`node-routes-read` returns three facts at once (`node-routes-read/v1`): which part of the nginx tree is issued
to the node at all (`router`), what it wrote (`registry`) and what its deployments declared (`declared`).
`declared.writer` names the allowed writer (`project` or `node`); `installed` reports
only about a record in the node registry, not about whether the route works. `router.owns` means
the presence of an `includeRoot` namespace, not the right to rewrite the whole nginx.
`declared.pathPrefix` keeps the exact effective prefix from the owner catalog, including the trailing `/`.
The route ID's name does not determine the path. Support for this field is declared by node surface 1.6;
an old answer without the field does not prove a root route.

The internal compatible routes contract (`CompatibleNodeRoutesReadResultSchema` and
`CompatibleDeclaredNodeRouteSchema`) is enforced by `readCompatibleResidentNodeResponse` and
`createNodeReadOnlyClient` from `stitchdevkit/release/read-only`: additional fields are kept, a damaged
prefix refuses with the exact `result.declared.<index>.pathPrefix`. A missing prefix
of an old answer stays `undefined`; the default `/` is applied only by the owner schema
when reading a declaration/catalog. `declared: []` and the absence of `declared` are distinguished.
"Wrote nothing" and "there is nothing to write" stop looking the same.

### One command is declared once

The installation kept six parallel lists: sources, compilation inputs, staged outputs, compilation
pairs, symlinks and profile paths. Adding a command to five of the six is not a compile error but a
command that exists in the sources and on no machine; that is exactly what happened with the read of port
ownership. The list is now one, the rest is derived from it, and the installation receipt lists the commands
by their names on disk — and a failing test catches a declared command that is not in the receipt.

### Publishing the suite is not a deployment

The lane carries deployments. Publishing the suite itself has no runtime root, no processes, no
activation, no rollback target, and passes through a different state machine, so it is written into **its
own** journal by `publication-observe` and read by `publication-runs-read` — including a failed publication
with the stage at which it stopped. The node snapshot's `releases.publications` and the event stream read
that journal. Putting its events into the shared lane would be a new value in a shared enum, that is, a
"wrong value" for every installed reader older than the change: exactly the refusal this same
version fixes.

## Workspace is not serving

Every execution node has four disjoint roots:

```text
workspaceRoot       editable checkout, agent/HMR work
runtimeRoot/
  releasesRoot/     sealed compiled candidates and retained releases
  stateRoot/        mutable runtime, cursors, receipts and caches
```

`createReleaseLayout` derives `releasesRoot` and `stateRoot` as separate directories beneath
`runtimeRoot` and refuses a runtime root that is the filesystem root or the repository itself. A
process may serve only beneath one exact
release root. Editing a workspace therefore changes no running byte. Every publication resolves
one committed or workspace-snapshot revision, builds a new candidate, seals it and activates it
atomically.

## Runtime routes

Routes are deployment-owned desired state next to runtime targets:

```text
route id → domains + TLS/listeners → loopback upstream → runtime target id
```

A route to a `static` target carries the directory the node serves in place of the upstream
(`serving`, and the destination `file://<runtimeRoot>/current/<root>`); everything else about it
is the same route (`static-site-release.md`).

The declaration contains no nginx path or command. Activation seals routes into the immutable
runtime manifest and registration copies them into the revisioned host apps catalog. The installed
reader executes only fixed `nginx -T`, parses effective server blocks and joins them to the exact
catalog revision and active target rows. Missing, ambiguous or mismatched domains, listeners,
upstreams and targets degrade typed rows. A caller cannot select a domain, config file, process,
unit or shell command.

DNS is separate observation evidence. A matching nginx declaration does not claim authoritative
DNS, and DNS does not prove which local process receives traffic.

The locator keeps the full route declaration: prefix, exposure, TLS, logging and the name of the variable of
the issued port. Status, reasons, certificate observation and effective upstreams are passed
separately; observed drift does not replace the original default policies.

### Project-owned routes and explicit node generation

A project owns its vhost by default, including maintenance, WebSocket/SSE, ACME and proxy
semantics. Declaring a route never authorizes the node to rewrite nginx. The fixed `nginx -T`
reader compares each declared domain, listener, location prefix, upstream origin and actual
certificate/key reference with the active target. A static HTTP redirect to the same HTTPS
authority is accepted without a generator policy. Several roles may share a domain with distinct
paths. A conflicting deployment owner, wrong prefix, upstream or TLS reference is drift;
unavailable, dynamic or unresolved configuration remains `unknown`. This bounded inspection
does not prove DNS, public reachability or every application protocol; external probes remain
separate evidence.

Node generation requires both `routes.includeRoot` and exactly one `routes.domainPolicies`
entry matching the deployment identity and complete domain set. Omitted, empty, duplicated or
conflicting grants confer no write authority. The existing policy is the explicit opt-in; no
additional flag or automatic fleet migration is required. A policy may name the hand-written
vhost it takes the domain over from (`predecessor: { file, sha256, scope }`): the first release
that finds a server for the domain outside the include root retires exactly the reviewed bytes
in the transaction that installs the node's fragment, and restores them if anything after fails.
For a route of files the takeover first reads what the vhost does (`readPredecessor`) and refuses
`predecessor-parity-lost` when the grant would drop any of it — a redirect, a listener, a TLS
include, the scanner guard the route's `logging` would install; a directive no field carries is
taken as lost only when `predecessor.acceptedLosses` names its text, which the loss prints as the
entry to write; the loss of a field is kept by the field, never accepted. The key is optional and
read strictly: a node writes it only when every DevKit that reads its profile — the node's own and
the release engine of each application on it — is 0.270.0 or newer. `first-host` of a site prints the same losses and the entry that
keeps everything a field carries. `routes.exposureAddresses`, certificate
ownership and log ownership describe their own resources and do not authorize vhost writes.
Canonical activation skips project-owned groups; a direct install request without a grant refuses
`domain-ownership-undeclared` before nginx I/O. In the generated mode:

```text
repository declares the role → node supplies the place → reservation supplies the upstream
```

The node reads its rendered bytes back through the same grammar before installation. Retirement
uses the recorded composed filename and digest, never a filename guessed from a role. It requires
the domain grant, checks the canonical include boundary and foreign configuration under the common
reload lock, tests and reloads once. A failed test/reload restores its own previous bytes with CAS;
foreign edits are refused and preserved. Recovery restores recorded node checkpoints and never
reinterprets a project declaration as permission to generate a vhost. An intentional removal is
represented by a checkpoint with `installedSha256: null`; omitted hashes retain their existing
meaning, and a concurrent writer prevents restoration.

Exposure is `public | tailnet | localhost` and is a property of the deployment, not a string in a config
file. Left undeclared it follows the environment: only production faces the public internet, and a
preview defaults to `tailnet`, because a preview nobody outside can reach is an inconvenience while
a preview the whole internet can reach is an incident.

**Fencing neighbours.** A reload rereads the whole tree by definition and no fragment can opt out of
that, so the achievable promise is not "your edit is not applied" but "we notice and stop". Before
the reload the foreign part of the effective tree — every `# configuration file` section outside the
owned include root — is fingerprinted per file and compared with the fingerprint taken when the
release decided to proceed. A mismatch refuses and names the files that were added, changed or
removed. An `nginx -t` failure is classified by whether it points inside the owned include root, so
breakage we caused is distinguishable from breakage we merely found.

**Ordering.** Activation happens first and the fragment second, which closes the window an operator
sees from outside: a route pointing at the new revision while the process is still the old one. If
anything after activation fails, the previous bytes are restored before the process is, in one
transaction. The reload lock is taken at node level: the release lock is held per runtime root, and
a reload is global.

### Creating and retiring a deployment

These two operations are the only way the set of placements on a node changes. Nothing else adds a
deployment and nothing else removes one — not cleanup, not reconciliation, not a rollback.

Creation issues what the deployment owns: the runtime root, the port reservation for the declared
variable, the catalog row. Retirement gives all of it back, in the one order that has no bad
window — **route → processes → units → reservation → catalog**. Stop accepting traffic before you
stop being able to serve it; the reverse leaves a window in which the route points at nothing.

Retirement is explicit and never inferred. "It has not been observed for a while" is not evidence
that a deployment is unwanted, and since a deployment may legitimately have no listener at all, that is now
normal for a whole class of them.

A partial retirement names the step it stopped at and leaves everything after it untouched — a
reservation is never half-freed — and calling it again continues from there. A freed port is
quarantined before it can be issued again, so a new deployment does not inherit a neighbour's cached
mapping. Removing the deployment's data is a separate, opt-in decision, because it is the only
irreversible one.

#### The database a deployment was issued

An ephemeral deployment is issued a database of its own; a persistent one keeps the one it was
pointed at, because taking that away would be this mechanism doing the damage it prevents. The node
decides *whether*, the consumer's declared capability decides *how*, and the node owns the record.

The consumer declares the pair `database.adapter.ephemeral.provision/release` in its ReleaseProject
declaration. The node calls them with the exact deployment identity, the declared environment names and the
owning state root; provision returns the values of **all** declared names, without extra
keys and empty strings. A persistent deployment keeps its existing connection.
The capability schema does not require a consumer lock, PID checks or a registry of its own:

```ts
import type { ReleaseDatabaseAdapter } from 'stitchdevkit/release';

const ephemeral: NonNullable<ReleaseDatabaseAdapter['ephemeral']> = {
  provision: async (context) => ({
    DATABASE_URL: await databaseService.provision(context.identity),
  }),
  release: async (context) => {
    await databaseService.drop(context.identity);
  },
};
// In the existing declaration: database.adapter.ephemeral = ephemeral.
```

`databaseService` is a product capability; its engine, credentials and idempotent naming
belong to the consumer. `release` must be idempotent: an uncertain provisioning effect may
require cleanup even without a confirmed issued result. Local callback tests
do not qualify actual PostgreSQL effects.

The node keeps `deployment-databases/v2`: `provisioning` and `releasing` contain the operation UUID
and the process instance; `issued` and `release-failed` are settled states. A PID match alone
is not enough for the right to retry/settle. Admission/claim publication and terminal settlement
are serialized by one node lock, while the external provision/drop are performed outside it. Settlement
checks the exact operation, state, PID and the captured process lifetime. The registry is published by an
atomic writer with directory durability; duplicate deployment identities and a corrupt/unavailable
registry refuse before the external callback.

A repeated issue for `issued` returns the saved values without a new provision only
when the declared environment names match. A changed declaration refuses with
`database-environment-invalid` and requires reconciliation; old values are not substituted
under the new declaration. An issued row without the full declared environment is a corrupt registry. A
foreign live operation, including another invocation of the same PID, gets an in-flight refusal.
Unknown/null process evidence does not mean death and does not allow a collector drop. A native
proof-of-death makes the unfinished intent a reconciliation debt; a new database cannot be issued on top of
the debt.

A failed effect or an invalid returned environment keeps `release-failed` with the validation cause.
A successful provision after the claim has disappeared also keeps an uncertain-effect debt and returns
`database-claim-superseded`, without a green receipt. A stale drop settlement returns `owed` and
keeps the successor claim. If the registry cannot be read/committed after the effect, an
AggregateError keeps the primary and the settlement causes; the collector does not suppress it with the
promise of an existing debt record.

Preview cleanup calls `collectDeploymentDatabaseDebt` only for its own project with a
declared release capability; other projects' rows stay untouched. The outcome contains the
confirmed collected/owed identities. An effect/registry error interrupts the collection with the
kept cause; a repeated read of the debt is available through `deploymentDatabaseDebts`.

An expired preview of its own project is removed by cleanup through `retireDeployment` with the node's driver:
the route, the processes (the stop is confirmed by reading the PM2 list or a unit's `ActiveState`), the units,
the reservation, the catalog row — and only after a completed retirement does it release the issued root and
the database. A retirement that stopped names the step and holds the port, the root and the database until the
next cleanup, which continues it. Only an unfinished record is continued: a finished one is the tombstone of a
past retirement, and the same identity, deployed again, is removed again in full.

The border with retention is written the same way on both sides: retention owns the generations
*inside* a deployment — it measures, plans and removes release roots — and never the deployment itself.

### Certificate ownership

Every route with a TLS listener names an owner: `node-owned`, `external`, `node-issued`, or `none`. `none` is a
statement that the route serves no TLS; a TLS listener without a declared owner is *undeclared* and
is refused rather than resolved.

`node-owned` claims the fact, not the issuance. DevKit does not become an ACME client: it owns
knowing that a certificate exists and when it stops being valid, and obtaining one stays outside
this boundary.

`node-issued` names no file. `devkit setup` has certbot of the node issue the certificate by the names of the
route ([small-apps.md](small-apps.md#the-address)), and the route finds it by them, in
`/etc/letsencrypt/live/<name>`. certbot stays the ACME client: it holds the account and renews by its own timer.
The files are the node's own choice, so `credentialRoots` need not name them.

Existence and expiry are checked **before** `nginx -t`, because a fragment naming a certificate that
is not there fails the test for the whole tree and takes the neighbours' reload down with it.
`missing`, `expired` and `unreadable` are separate typed refusals, and nothing is installed for any
of them.

Expiry is decided, not defaulted: an expired certificate refuses the *next* installation of that
deployment's fragment and never stops, retires or reloads away a route that is already serving —
tearing a live route down because a certificate expired converts a warning into an outage. The
warning itself (`expiring`, three weeks by default) is carried in the routing snapshot and printed
by the locator long before it becomes a refusal.

A renewer is a second writer to the same global tree, on its own schedule, with its own reload that
we neither trigger nor see. The declared certificate paths and their directories are therefore
excluded from the foreign fingerprint as *expected to change* — a renewal replaces a whole lineage
directory more often than it rewrites one file — while every other change outside the owned include
root still blocks the reload.

This is also what makes a public preview a decision. Before ownership existed it was impossible for
the wrong reason: not privacy, but the absence of a certificate. Now a public preview with a valid
certificate installs, and one without is refused by name instead of silently falling back to
`tailnet`.

A deployment without a route is a complete state, not a missing one. A queue, a bot and a scheduler hold
no reservation and own no fragment; no path treats them as half-configured or shows them as
`unbound`. `drift` remains an honest verdict for the parts of the tree the node does not own.

## Revision execution

The node-local release launcher is staged with `--detach` and transfers ownership to a transient
systemd unit before acceptance returns. Its checksummed artifact includes `publication.json`; the
launcher accepts that file only beside its own verified bytes and passes the parsed context to the
engine, so receipt and verified event retain request/source/policy/profile/plan identity. Neither
committed nor workspace-snapshot publication creates a caller-selectable transport, path,
executable or unit. DevKit has no executor that accepts a publication request: the symmetric
executor and its deploy-transport driver had no caller and were removed.

## Exact revision publication

There is no separate emergency release kind. Committed source and an explicitly captured dirty
workspace snapshot are provenance variants of the same exact revision. Both follow one lifecycle:

```text
source-resolved → planned → gated → candidate-sealed → activated → verified → terminal
```

`standard | expedited` is gate policy, never source or release identity. Scope, components and
planned gates come only from the sealed `ComponentReleasePlan`. Standard executes every planned
gate. Expedited may omit only owner-declared deferrable gates and cannot omit for database or
control-plane impact; candidate sealing, activation safety and runtime verification are mandatory.
The version and changelog a release writes about itself are `releaseMetadataPaths`, not
control-plane paths, so a calendar release, which pins its version every time, can still defer.
Deferrability is a property of the project gate definition and is copied into the digest-sealed
plan. The canonical component plan is resolved from owner config after the source and policy are
known; the caller cannot submit a publication plan, scope, gate definition, or executed/omitted
gate list.

A workspace snapshot remains pending canonical history until a separately published committed
revision produces verified evidence for the same deployment and environment-profile revision.
Equal canonical serving digests over sealed output trees and process-output bindings reconcile
provenance; mismatch is `divergent`. Reconciliation mutates no process, placement or active SHA and
does not authorize rollback or weaken production forwardness.

Both auto and rehearsed-then-deploy lifecycles write a durable verified receipt and v3 verified
event carrying publication context plus a canonical serving digest. Reconciliation accepts only
cursor/digest/attempt references through a trusted fixed-root reader. That reader binds retained
journal event, receipt, invocation, deployment, profile, source, serving digest, execution plan and
gate evidence; callers cannot submit receipt bytes or a path. Nullable, expired, forged and legacy
evidence is refused before reconciliation.

## Placement switch

Moving serving ownership between nodes is a different transaction from publishing code:

```text
preparing-target → target-ready → previous-fenced → traffic-switched
  → verified → previous-retired
```

Before fencing, failure is ordinary `failed`. After ownership mutation, an ambiguous observation
becomes `ownership-unknown`; the controller must not guess or start a second owner. Exclusive
placement claims are revisioned and the federated registry refuses split-brain. Development and
preview profiles can be non-exclusive without acquiring production ownership.

## Package surface

The contracts and deterministic projectors live in exact domain modules under `src/node/` and `src/runtime/`
(`node/route/routing`, `node/revision/revision-publication`, ...). The package exposes only the two subpaths
that consumers import (`node-control/revision-publication`, `node-control/route-logging`); the
other modules are internal to the engine and the node binary, and there is no wildcard export.
The runtime drivers receive their host-command runner as `command: typeof runFiniteCommand`, the one
runner of `stitchdevkit`; a driver states the environment, the descendants policy, the output
budget and the deadline of every command it asks. There is no new aggregate barrel forcing an operator-only
consumer to load routing or placement code. The modules are generic: no fleet hostnames, consumer
paths, domains, ports or business identities exist in package code or fixtures.
