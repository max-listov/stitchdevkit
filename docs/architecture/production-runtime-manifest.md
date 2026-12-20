---
title: Production runtime manifest
description: Typed desired runtime state sealed into exact releases and published only after verified activation.
type: architecture
status: active
created: 2026-08-22
updated: 2026-12-19 16:47 +04:00
---

# Production runtime manifest

## Source of truth

Production desired state belongs to the deployment declaration in the release project config. At the
prepare stage DevKit materializes the declaration into `.release/runtime-manifest.json` inside the exact immutable
release. PM2 state and dump, systemd runtime state and Docker inventory are the adapters' observed state
and cannot create or change desired state.

The manifest uses a stable observation identity (`projectId`, `deploymentId`, `environment`)
and an exact Git SHA. A target has a discriminated kind `pm2`, `systemd`, `docker` or `static`; lifecycle,
criticality, probes and a numeric resource budget are declared explicitly. A `static` target is a directory of files
that the node serves: instead of a resource budget it carries `serving`, and its project declares the supervisor
`static` and no processes at all (`static-site-release.md`). Production policy admits only
literal `false` for the dev, watch, HMR, build and typecheck capabilities. The schema is strict: a shell or
restart command, environment values and secrets are not caller-supplied manifest fields.

## Which repository the release comes from

The manifest carries `repositoryId` — the key that the repository declares about itself. The value
is read from `.passport.json` of the prepared release tree, that is, from the exact checkout
of the commit being released; a checkout without the declaration gets the refusal
`runtime-manifest-repository-undeclared` with the full path to the file. There is no substitution: `projectId` in the
deployment identity is the name of the release's project, not the repository, and passing one off as the other would
bring back the very guess that the field was introduced to remove.

Release reads the file name and the identity projection directly, without reaching the full Quality
passport parser and operational engine. Both APIs live in one package; the narrow reader
preserves the contract of the node's multi-call binary. The gate
`packages/sdk/release/test/a-release-names-its-repository.test.ts` checks that
both readers extract one identity from the same bytes. The format here is JSON, not JSONC.

Keeping the narrow reader isolated from the quality passport module keeps the native source parser
out of the node runtime binary.

The source is the release tree, not `project.repositoryRoot`: at a consumer the repository root is often a bare
git directory that holds no working files at all, while the prepared tree is exactly the commit
being released. Both derivations that must agree (materialization and the check at activation)
read, by construction, the same bytes.

The field is optional in the schema and required on write: the node reads manifests sealed before it
appeared, including rollback generations that may need to be activated. The key travels further along
the same chain — host catalog, `node-targets-read`, the `host-apps-snapshot` rows — and everywhere it is
absent rather than substituted if the deployment was registered before the field: "the node was not told" is
a state the reader can do something with, while a key reconstructed from the project name would be
that same hand-written dictionary, only without an owner.

Optional route declarations bind canonical domains, listeners/TLS and an explicit loopback HTTP
upstream to one declared target id. A route contains no nginx path, reload command or arbitrary
configuration fragment. Manifest validation refuses an unknown target; the host catalog keeps the
same sealed declaration for the fixed effective-config observation described in
[node-control-plane.md](./node-control-plane.md).

## Activation transaction

Before any activation, including a retained rollback, the engine reads the manifest from the canonical place of the
exact release and compares it with the current typed declaration. A manifest that is missing, substituted or
belongs to a different identity/SHA stops activation before the runtime changes.

After successful process activation and runtime verification the engine, under a separate registry lock,
publishes `state/runtime/manifests/active.json` by atomic rename. The entry contains only the observation
identity, the release SHA, the SHA-256 of the canonical manifest and a timestamp. No arbitrary artifact path is
stored: the exact manifest is always derived from the release SHA through the canonical release layout and
checked again under the same lock before publication.

For the built-in systemd supervisor the declaration is bound to the runtime through one explicit
`process -> .service unit` map. Validation demands correspondence in both directions: every systemd
target has exactly one binding, and every binding is represented by a target. So the manifest cannot
declare a foreign unit, and the adapter cannot silently manage a unit outside desired state.

If `hostApps` is enabled, every continuous systemd target must have an exact boot contract.
A legacy/provisioned unit may declare `operator.boot` directly. For a managed systemd binding
the consumer instead declares only a fixed launcher/args, a service account and a bounded loopback
probe in `createSystemdSupervisor`. The optional strict `policy` adds only bounded fields:
`memoryHigh` (`'memory-max'` or `{ percentOfMax }` strictly below the ceiling), `memorySwap:
'disabled'`, integer `tasksMax`, a fixed `oomPolicy: 'stop'`, `killMode: 'mixed' | 'control-group'` (a managed application defaults
to `mixed`: SIGTERM only to the main process, so that the application finishes the work started by its
child processes; the unit's remains get SIGKILL after the main process exits or on timeout),
a typed `always | on-failure` restart with a bounded delay, and `startLimit` — the restart budget
(`intervalMs`, `burst`). A raw directive/value, unit text and a drop-in path are not accepted. DevKit itself renders
`.release/systemd/<unit>`, computes SHA-256 and adds a derived `operator.boot` with a
release-relative executable/cwd, state-relative exact environment binding, fixed project
environment file and the same policy. The caller does not choose the install path, unit fragment or digest. The
same check is repeated when the
materialized manifest is registered in the host catalog, so incomplete desired state does not reach the active
registry. Reboot reconcile proves again the unit digest, process paths, environment, memory
high/max, zero swap, CPU quota, tasks, OOM/kill/restart policy, start limit and probe before `start`.
Effective
`systemctl show` is checked separately from the fragment digest, so an overriding drop-in is also
fail-closed. After `start`, or for an already running unit, the reconciler repeats the bounded loopback probe until
success or the full declared timeout, so normal startup latency does not leave the boot oneshot in the
failed state. The durable receipt distinguishes `binding-mismatch`, `start-failed`, `readiness-timeout` and
terminal `probe-failed`; `apps reconcile` returns success only when all boot-owned targets
have converged. A retained catalog of an older version stays readable, but a target without a binding gets
`migration-required` and is never started. Scheduled and non-systemd targets get
`not-boot-owned`: they are observable but do not belong to the boot reconciler.

`operator.log` is derived, not declared, for both kinds the node can read. For a current
managed systemd unit the source is taken from the unit itself: both streams are directed into a deterministic
namespaced journal, and `operator.boot.logLifecycle` holds the exact digest of the installed bounded
retention policy. Old units without a lifecycle keep the combined file without implicit migration.
A declaration naming another source is rejected as `operator-log-source-mismatch`. For a `pm2`
target the source is taken from the same process declaration: the engine binds PM2's `pm_log_path` to
`logs.combined` and checks that binding on every activation as a condition of the application's canonicity.
A caller-supplied `operator` on a pm2 target is rejected as `pm2-operator-derived`, and a target naming
an undeclared process as `pm2-operator-process-undeclared`. One fact written twice
is free to disagree with itself, and this contract has already paid for that.

A candidate that has not reached successful verification does not change the active set. If verification triggers an
automatic rollback, the manifest of the restored retained release is published only after its
successful verification. A manual rollback performs the same transition. The publisher presents the expected
previous active SHA: the first concurrent writer of one identity performs compare-and-swap, a stale
writer gets a refusal. Different deployment identities serialize read-modify-write and lose no
entries. An idempotent publish of an already active SHA does not rewrite the registry. Atomic replace guarantees
that readers do not see a partially written state.

## Deployment lifecycle

The registry keeps active entries and durable lifecycle tombstones in the backward-compatible
`active-runtime-manifest-set/v1`. A unique identity cannot be in both
collections at once.

- `active -> retired` removes the identity from the expected set only after a successful call of the external
  verification capability. After the verifier the registry is read again under the lock; any concurrent
  change breaks the CAS and leaves the old state.
- `retired -> decommissioned` requires a separate successful verification and the same CAS.
- `retired` and `decommissioned` keep the identity, the last exact SHA/digest, the verifier id and a
  timestamp. A tombstone blocks a stale deploy and does not allow a deployment to be resurrected implicitly.

The verifier is a capability boundary: DevKit does not guess a removal from a missing process,
path or name. A verifier error changes nothing in desired state.

## Compatible verification after delivery

`verifyCompatibleRuntimeManifestInventory` from `stitchdevkit/release/read-only/wire-client` verifies an inventory already returned by an owner
command. It has no filesystem discovery, credentials, execution or transport. Revision and embedded
manifest digests are computed over the received JSON shape first. Only after both layers match may
the reader project historical omissions: `routes: []`, `activationSet: null` and
`rollbackReleaseSha: null`. Writer schemas stay strict and live bytes are never rewritten.

The compatibility result is typed rather than optimistic: current and supported historical shapes
return `ok`; known non-success owner outcomes remain `owner-outcome`; new outcomes, versions and
additive fields are named separately; malformed values and manifest/revision tampering fail closed.
`digestsVerified: true` on an unsupported shape means only that the received immutable identity was
proved—it never authorizes that shape as current desired state.

## What the publication is compared with

Publication is a compare-and-set, and it is compared with **the registry's own previous state**,
read once before the release touches anything. Not with `current`: `current` names
the last **activated** release, verified or not.

The difference cost a conveyor. A release that failed verification moves `current` and publishes nothing,
so the two facts diverge for good: every following release expected the failed SHA, found
the last published one and refused — **having already activated production**. The same refusal also caught
the automatic rollback, which also publishes a manifest, so recovery ended in
`manual-required` with a fully healthy process. A rerun without new commits was planned
as a no-op: the conveyor could no longer issue a receipt for the revision that is actually serving.
Measured on a live node — a day and a half of a healthy process about which not a single line could be recorded.

`expectedActiveReleaseSha` is therefore required and has no default: `null` is a real answer
("nothing has been published for this deployment yet"), and a default would read it as "the caller
said nothing" and substitute a SHA that means something else.

A node that is already in divergence gets out through `verify`: a command whose whole job is to prove
what exactly is running, and which records that. It activates nothing and changes not a byte; the verdict
has been reached, and the publication records it.

Publication renders the units to compare the manifest with the exact declaration, so it needs the node's
answer about sockets. It is taken from the project (`project.nodeSocketGrants`), not from an argument: the argument
passed through eight places, and publication was one of the two that lost it. `verify` runs as a
separate process and therefore asks the node itself, exactly as the release it checks does.

## What happens after a unit hits its memory ceiling

`OOMPolicy=stop` does not cancel `Restart=`. Measured on systemd 255 with `MemoryMax` and
`MemorySwapMax=0`: the cgroup kill sets `Result=oom-kill`, the unit goes to `failed`, and
the declared `Restart=on-failure` brings it back up. The man page wording ("terminated cleanly by
the service manager") describes what systemd does with the unit's processes, not the class of outcome:
the outcome is a failure, and it is restartable.

Permanent downtime comes not from the OOM policy but from the **restart budget**. After `burst` starts within
`intervalMs` systemd writes `Start request repeated too quickly` and leaves the unit in `failed`
for good. Before `startLimit` appeared in the contract this budget was not declared at all: it came from the host's
`DefaultStartLimitIntervalSec`/`DefaultStartLimitBurst` — that is, a revision-bound unit took
its reboot semantics from a file that is not in its digest, and one and the same release behaved
differently on two machines.

So `startLimit` is declared by the project and always rendered into `[Unit]`, even when it matches the
host default: the schema default is systemd's 5 starts in 10 seconds, so the behaviour of already
released manifests does not change; what changes is only that it is recorded, covered by the digest and
compared through `systemctl show`. A continuous critical target that must always come back
declares `burst: 0` — this disables the rate limit (verified: 12 restarts in six seconds).

Separately from this, `memoryHigh` is no longer a literal. `'memory-max'` puts the throttle exactly at the
ceiling, that is, it leaves no headroom: reclaim starts at the same point where the kill happens.
`{ percentOfMax }` puts it lower, where the throttle has time to do what it exists for.

The incident is distinguishable after the fact, in both directions. `apps` takes the cause from `Result` (`oom-kill`), and
the fact "nobody brings it back up any more" from `failed` with a declared `restart`: while a restart is still
due, the unit reads as `activating`/`auto-restart`, not as `failed`. The incident
row therefore looks like `oom-kill/not-restarting`, and a unit stopped by hand shows
no incident at all.

## The digest of a recorded manifest is a function of the bytes, not of the schema

`manifestSha256` in the node's registry used to be computed over the **parsed** manifest, on both the write
side and the read side. So it was a function of the schema, not of the artifact: adding to the manifest schema any
`.default()` retroactively changed the recorded digest of every manifest written earlier.

Measured on a live node: one added default (`operator.boot.policy.startLimit`) turned three
registered placements into `digest-mismatch`. The node refuses fail-closed, and the operator
surface shows `observer-unknown` — the placements became unobservable, although nobody had touched the
artifact: its canonical form still hashed to exactly what is recorded in the registry.

Now both sides compute `digestRuntimeManifestSource()` — the sha256 of the canonical form of **what
was read from the artifact**. Parsing remains, but only for validation, and no longer decides identity.
The canonical form, not the raw bytes: the artifact is stored with indentation, so a hash of the bytes
would invalidate all existing registrations, while the canonical form matches the values already recorded —
no migration is needed, and no re-registration either.

Substitution is still caught: when the content bytes change, the canonical form changes. Only
reformatting is not caught, and that is not a substitution.

## Retention and recovery

Release cleanup uses the same registry lock as publishers and lifecycle transitions. Before
classification it rereads every active manifest from the canonical retained release,
checks identity, SHA and digest and adds hard pins for the active SHA and its
`rollbackIdentity.releaseSha`. Missing or tampered active evidence stops cleanup before any
deletion. So the active manifest can always be restored from a retained artifact, and the declared
rollback release does not drop out of the retention window. After a verified retirement these pins disappear, and
the ordinary retention policy can again delete artifacts.

The set of processes for checking a settled activation belongs to the serving generation. GC reads
`runtimeGenerations` from its `.release.json`, checks canonical digests, the exact SHA, the release/state
roots and the declaration names. Additional local records do not replace the descriptor.
Absence of a proven inventory
stops the cleanup; the names of a future candidate and the activation receipt itself do not replace the declaration.
Adding or removing a process in the next release therefore does not change historical facts.

Actions, bindings, post-activation snapshots and output keys must match this inventory;
output digests remain bound to the canonical activation-set identity. The logical SHA of the activation-set
must match the SHA of the retained generation. The inline `runtimeGeneration` of every binding is compared
with the canonical disk declaration of the same generation, even when the digests
are correctly recomputed; the embedded copy does not replace the source of authority. Every binding is checked
against its own generation, including `skip` in a selective release, and pins its SHA
in retention. An unproven identity, an escape from the releases root or a contradiction in the evidence causes a
refusal before deletion. GC does not rewrite immutable metadata, does not start processes and does not use
an old persisted runner to bypass the check of the current node profile.

## Bounded active inventory read

`createActiveRuntimeManifestInventoryReader({ runtimeRoot })` binds the trusted owner root once.
A remote request accepts only an optional `maxBytes` (1 MiB default, 8 MiB hard ceiling), and the
runner offers the same surface as a command:

```text
active-runtime-manifest-read [--max-bytes BYTES]
```

Under the registry lock the reader reads only the canonical `active.json` and the manifests derived from the
registered exact release SHAs. Files are opened without following a final symlink, and their total
size is checked before parsing. The caller cannot pass a runtime root, path or command.

A successful `active-runtime-manifest-inventory/v1` snapshot returns `revisionSha256`, the total
`sourceBytes`, lifecycle transitions and every active manifest in full: observation/release/rollback
identity, production policy and all declared PM2/systemd/Docker targets with lifecycle, criticality,
probes, resource budgets and routes. The revision is computed from a canonical semantic snapshot without filesystem paths;
an identical inventory has an identical revision regardless of JSON formatting.

Typed negative outcomes: `corrupt-registry`, `missing-artifact`, `invalid-artifact`,
`digest-mismatch` and `oversized`. None of them turns into a partial inventory; the consumer must
treat the snapshot as unproven. Active registry reads (`ReadableActiveRuntimeManifestSetSchema`
built on `ObservationActivationSetIdentitySchema`) preserve unknown additive JSON fields inside
digest-sealed `activationSet` bindings written by newer DevKit releases so an older node reader
does not misreport a newer verified deployment as `corrupt-registry`, while still verifying both
`runtimeGeneration.digest` and `activationSet.digest` cryptographically over the full object so
any tampered or malformed registry still fails closed as `corrupt-registry`. Writers validate new
entries strictly against `ActiveRuntimeManifestEntrySchema`.

A settled `ok` is not reread. The reader remembers it against the identity of the files — device, inode,
size and mtime of the registry and of every artifact that registry named — so a hit costs one
`lstat` per file and no parse, digest or canonical JSON. All writers here publish by atomic
rename, and an artifact under its own release SHA is immutable by construction, so a changed file
is a different inode, not the same inode with new bytes. The memory lives in the process, not in the factory:
callers create a reader for every operation, and a memory inside the factory would be rebuilt for every
question. A new activation, a vanished artifact and a different `maxBytes` are read anew; refusals are not
remembered at all — they are cheap, often describe a moving target, and `digest-mismatch` already means
that the registry and the artifact disagree. The reason for the change is measured: reading the whole inventory on every request
cost the node's reading service 6.3% of a core without a single change in the system; on six deployments one
read takes 3.279 ms against 0.435 ms.

## Boundaries

The manifest declares desired targets and does not create Linux users or Docker lifecycle. For an opt-in
managed systemd binding the built-in adapter owns the unit fragment and the resource policy: prepare creates an
immutable revision-bound artifact, activation reconciles its bytes/digest again, atomically replaces
only `/etc/systemd/system/<declared-unit>`, runs `daemon-reload`, enable and a unit-scoped
restart. Activation runs in two passes: first all units and bindings of the selected processes are written,
then one `daemon-reload` for the whole activation and the needed `enable` calls, and only then the restarts — a reload
rereads all units of the node, and before this a project with several processes paid for it once per
process. An error restores the previous bytes, enable state, environment binding and process; publication of the
active catalog happens only after the ordinary readback/probe boundary. An unmanaged binding
keeps the previous provisioning contract and only reconciles an already installed explicit unit.
Observation, alert delivery and UI remain separate layers. Runtime adapters match the typed
target identity with the actual state without turning that state into a source of truth.
