---
title: Internal release origin
description: A signed content-addressed origin for GitHub-independent delivery of the StitchDevKit suite and the source snapshot.
type: architecture
status: active
created: 2026-08-22
updated: 2026-11-25 06:40 +08:00
---

# Internal release origin

## The bounded internal-release operator

Internal package publication uses the existing runtime-owner transport:
`jobs` → `job-start` → `job-status` / `job-observe`. This is not an application `publish`.
`declareInternalReleaseJob` and `InternalReleaseJobRequestSchema` live in the internal module
`src/node/job/internal-release-job.ts`, which is compiled into the node binary.

The owner install declares the job `publish-internal-release` with the fixed executable
`/usr/local/bin/stitchdevkit-release-operator`. The catalog reports only parameters and limits,
not a command, paths or a signing key. The arguments: `action` (`start`, `retry`, `resume`) and
`profile-revision` — the only allowed SHA256 of the current sealed owner profile.
Seal updates this digest; the resident reads the current declarations before accepting and executing.
The CLI re-checks the digest and calls the same `runCanonicalRelease`: gates, signature,
transaction fence and the independent receipt check are not replaced by another publisher.

`start` requires an absent transaction state; `retry` and `resume` require a state of the same
version/SHA. A preflight refusal before the state appears is repeated through `start`, not `retry`.
The same `requestId` + selector + arguments return the existing job; a change of the payload
with the same id gives `idempotency-conflict`. Admission is serialized by a kernel lock; losing the
request index does not lose the durable record. A restart of the owner marks the job interrupted rather
than repeating the publication automatically: continuing needs a new requestId with `resume`.

The caller must have transport grants for `jobs`, `job-start`, `job-status`, and if needed
`job-observe` / `job-cancel`; owner grants — `runtime-read` and `runtime-job` with the target
`publish-internal-release`. Write authorization checks exactly the job name. Seal/installer do not
add callers automatically. Neither the version, nor the source SHA, nor a host root is accepted from the UI:
a new candidate is sealed in advance by the owner.

The job status is the state of execution, not a publication verdict. The outcome is read through the existing
owner observation/receipt readers; a release counts as published only by an independently
verified `release-verified` receipt. Timeout/cancel stops the process group with SIGTERM,
then SIGKILL; the memory reservation is admission, not a hard memory cap.

## Boundary

The internal release origin delivers an already built StitchDevKit suite and the corresponding full source
snapshot. The existing three-file suite manifest remains the canonical package identity. The origin manifest
adds delivery provenance and does not replace package manifests, the consumer receipt or the release verdict.

The origin is an ordinary owner-controlled filesystem root. A production target sees it as a local read-only
directory or a mounted/replicated volume; the code assumes no URL, GitHub API, registry protocol,
SSH or shell. The GitHub Release remains a mirror and can be chosen only explicitly.

## Layout and identity

```text
<origin>/
├── objects/sha256/<prefix>/<digest>  # single-package suite and source tar.gz objects
├── staging/<releaseDigest>.json      # signed, not addressed by the reader
├── releases/<version>.json           # immutable promoted manifest
├── channels/stable.json              # atomic signed channel head
├── channels/stable/revisions/        # immutable monotonic statement history
├── locks/stable.lock                  # exclusive writer fence
└── revocations/<version>.json        # immutable signed refusal marker
```

The producer signs an Ed25519 release manifest. `keyId` is the SHA-256 of the DER public key. The signed content
binds the version, the exact source SHA, the suite digest, all object names/digests/sizes, the source format,
the producer identity, the publication time, the expiry and the minimum retention. The private key exists only
at the producer; production gets an explicit public PEM and writes only the `keyId` into the receipt.

Objects are created through a temporary copy + an atomic hard link; the file and parent directory fsync
complete before the next boundary. A stage becomes published only after
the check of the signature, the suite relationship and all eight objects. A version path is never
overwritten; an idempotent retry accepts only already published identical suite/source
bytes. `stable` is a separately signed statement with a monotonic revision, the previous digest, the chosen
release/receipt digest and an explicit `promote|rollback`. The immutable history is written before the atomic
head; a concurrent writer gets a typed `fenced`, and a rollback requires a reason.

## The records are read by a node installed before the producer

The release manifest, the channel statement and the revocation are read by a node installed before the
producer of the next release was written. The reader checks the fields it knows, and computes the digest and
the signature over the whole record without the envelope (`signedContentOf`): a field added by a newer
producer is covered by the signature just like a known one, and does not make the record `corrupt-manifest`.
A record without unknown fields gives the previous digest — the published history reads unchanged.
The node installs the next version with its own installer (`devkit-apps-install` from the
added package) with the arguments pinned by the test
`a-new-installer-accepts-what-an-old-updater-sends`. Together this makes a change of the release format
an ordinary update, without a bridge for every node.

## Reader state machine

- `not-found` — the version or stable is not published yet;
- `ok` — the signature, the trusted key, the expiry, the optional expected suite digest, the revocation, the
  object sizes, the object digests and the suite relationship are verified;
- `expired` / `revoked` — the signed lifecycle forbids materialization;
- `identity-mismatch` / `invalid-signature` — the producer does not match the trust root;
- `digest-mismatch` — the caller's pin does not match the promoted suite;
- `partial-publication` / `corrupt-object` / `corrupt-manifest` — the origin is incomplete or changed.

No refusal writes into the consumer. Suite materialization is first assembled and checked in a sibling
temporary directory, then published by a rename. The source snapshot is copied through a temporary file.

## Canonical owner transaction

The root-owned `/etc/stitchdevkit/release-owner.json` pins the candidate SHA/version, the timestamps,
the origin/state roots, the gate user and the producer. This is an installation policy, not product source:
schema v2 accepts a canonical checkout only under `/home`, `/opt` or `/srv`, an immutable origin under `/srv` or
`/var/lib`, the transaction state under `/var/lib`, and keys only under `/etc`. The gate account must be
an existing non-root account; the checkout belongs to it or to root, the authority roots and the key
directories must be canonical, root-owned and not group/world-writable. The public key cannot be
writable by the group/others, and the private key is additionally not readable by them. Only
schema v2 is read: a profile of another version refuses with `release-owner-profile-migration-required`
naming the only edit (`schemaVersion` → `2`, the other fields the same). Two installations use the same
product bytes with different root-owned policy files and do not acquire each other's identity. The public
command accepts no scripts, paths or keys:

```bash
bun run release:publish
```

The whole release is one operator command from the canonical checkout after the commit:

```bash
bun run release <version>
```

It refuses if the tree is dirty or `package.json` names another version, and then in order
performs: `sudo bun scripts/release-seal.ts <HEAD> <version>` — sealing the root-owned profile with a
check of the checkout version, one copy of the previous profile in `.bak` (each seal replaces it; there are
no versions in the name) and an atomic replacement; `release:publish`; an independent owner approval;
`release:replicate`; `release:owner-install`; a push of the branch and the tag;
`release:mirror`; `status`. A failure of a mandatory stage stops the release and names the stage;
only the mirror is an optional witness. The final status is mandatory: bad and unknown
do not allow finishing the release wave successfully. A verified transaction confirms the publication,
not the convergence of the whole fleet. Status checks the versions of the installed surfaces and runs a
bounded `apps list --json` through the real resident/catalog on every declared node.
All stages are idempotent:
sealing the same SHA and version is a no-op, a repeated publication returns the already verified receipt, so
after the cause is fixed the command is repeated whole. A fixed commit of the same version
is sealed anew: the previous attempt is first set aside by the standard `release:publish abandon`,
which refuses (`release-attempt-published`) if it has already released a tag, a suite or a channel —
a published version is never sealed behind another commit, and on a refusal the profile does not change.
An attempt set aside closes its run in the publication journal with the outcome `superseded`.
An attempt of a previous version that the profile no longer names is set aside by
`release:publish abandon <version>`.

Explicit rollback uses a separate root-owned `/etc/stitchdevkit/release-rollback.json` request and
the argument-free `bun run release:rollback`. It can select only an exact retained signed release,
requires a bounded reason and sealed timestamps, appends a signed `rollback` channel revision and
stores an immutable rollback receipt. Caller-selected version, digest, path or command is absent.

An installed schema v1 is read compatibly and normalized to v2 only in memory. The next standard
operator installation writes v2; a package update does not rewrite the live policy by itself. Recovery
first restores the protected directories/ownership and the same sealed profile, then repeats the
argument-free transaction. Moving a policy between installations or placing a mutable
origin/state inside the checkout is not allowed.

The engine checks the matching root-owned Ed25519 private key before mutation, creates a transaction-owned
local clone without shared Git objects and makes a detached checkout of the exact SHA, runs the fixed
install/gates/smoke as the declared unprivileged gate account, creates an annotated tag
through a deterministic tag object + compare-and-set, builds the suite/source, publishes the immutable
version and the signed channel, and independently re-reads the origin. The state, bounded logs and the signed
receipt live in `/var/lib/stitchdevkit/release-transactions/<version>/`. A missing matching private key
gives `identity-incomplete`: the trust root is not created or rotated automatically.

The transaction is a list of stages in `scripts/release-transaction/`, not one function.
`engine.ts` (`runCanonicalRelease(profile?, environment)`) accepts the candidate (`admission.ts`),
makes the state directory traversable for the gate account, takes the fence and hands control to
`transaction-stages.ts` (`driveTransaction`): replay of a ready receipt, `candidate-workspace.ts` (the clone
and the workspace check), `gate-run.ts` (the three gate commands and their logs), `annotated-tag.ts`,
`origin-stages.ts` (pack, stage, publish, promote, the independent read), `receipt-issue.ts`. Outcomes
without a verdict are written by `terminal-records.ts`, the signature and the keys by `signing-identity.ts`,
the check of a ready receipt by `receipt-verification.ts` (`release:mirror` calls it too). Everything the
stages take from the machine lies in one `TransactionEnvironment` (`environment.ts`): the owner's uid, the
record roots, three questions to the node (headroom, installation policy, gate scope) and `host` — the only
door for every subprocess command (`host-command.ts`). A test substitutes a temporary layout and a recording
host, and the transaction runs unchanged (`test/release-transaction-engine.test.ts`). `release:mirror` is
built the same way: `release-mirror.ts` returns the profile, `release-mirror-run.ts`
(`runOwnerMirror(profile, deps)`) does the work.

The bootstrap exception requires a separate explicit owner authorization before mutation. Before the first
publication a recoverable rotation is allowed only when the origin is empty and a filesystem scan finds no
consumer copies of the previous public key. The owner keeps the previous public key and a root-owned
transition statement with the old/new `keyId`, the reason and the first effective channel revision; the new
revision then cryptographically pins the new producer key. After the first publication an ordinary rotation
requires a separate signed continuity contract and cannot use the bootstrap procedure.

Production/consumer fetch without GitHub:

```bash
devkit-update /path/to/consumer --dry-run \
  --origin /srv/stitchdevkit-origin \
  --trust-key /etc/stitchdevkit/origin-public.pem \
  --tag vX.Y.Z \
  --digest <expected-suite-digest>
```

Without `--tag` the signed `stable` is read. `--github-fallback` is a separate explicit decision;
the fallback is recorded as `github-release` with `fallbackFromInternal: true`. Without the flag an internal
refusal ends the command before the consumer transaction.

An updater released before the signed channel statement appeared cannot interpret the new
`channels/stable.json`: this is a protocol boundary, not damage to the suite. A managed consumer first
reads an exact retained signed release with the first compatible reader, resolves the target-owned updater and
applies that suite; the already updated reader repeats the ordinary read of `stable`. Both steps check
the signature, object digests, revocation and the three-file suite; manual copying of assets and the GitHub
fallback are not part of the bootstrap.

The origin does not promise that every historical updater can read all future versions of the channel
statement without an exact tag. For an old managed reader a one-off exact-tag cutover is used;
legacy channel parsers, compatibility envelopes and an indefinite historical regression matrix are not added
to current DevKit. Retained releases remain immutable audit/rollback/bootstrap evidence, not
parallel supported branches of the protocol implementation.

## Replicas and freshness

The contract has always provided that production sees the origin as "a local read-only directory or
a mounted/replicated volume". What was missing was anything that would create such a volume or complain
that it had fallen behind. Measured across the fleet: the publishing machine held fifty-four releases, a
second one a structurally complete store of two whose channel named a version twenty-eight minors older, and
a third held nothing. The middle one is more dangerous than the others: the directories are in place, the
trust key is beside them, the channel statement is honestly signed with the same key, and by its looks it is a
working origin.

`replicateReleaseOrigin` creates a replica by verification, not by copying a directory. The source is
**any readable tree**: a mounted volume, a directory where a transfer has just put the bytes,
a second store on the same disk. Nothing is trusted to the carrier: the source is checked before the first
copied byte, each object is re-digested after landing, and the target is checked once more
before it is allowed to declare a head. The write order is objects, the release manifest, the chain,
the head: an interrupted copy leaves the target with the previous head, which it can still back, not with a
head pointing at bytes that did not arrive.

A replica is partial by objects and complete by the published prefix of the chain. The reader checks
revisions 1..head and the digest of every previous link. A future suffix after an interrupted write is
allowed: it does not declare a new authority before the atomic head switch. Objects are copied only
for the chosen version at the head, because that is exactly what the consumer resolves.

The owned replica receipt keeps `highestRevisionSeen` between processes. Within a process the floor of the
already verified chain head additionally applies; `readOriginRevisionFloor` returns the shared floor of the
receipt and of the crypto-verified published statement, including a revoked release. A cold reader
root without a durable receipt checks the declared signed prefix, but does not know whether anyone has
observed a newer head before. A caller that needs antirollback between such reads must
keep the floor through the replica owner: a future unfinished suffix does not by itself prove
that a new head has already been published.

Freshness is derived from what is already signed: **the channel revision** and the head's `changedAt`. A root
with a replica receipt reads as `replica` and says when it synchronized; without a receipt, as
`source`. A head that has not moved for longer than the declared window (thirty days by default) is called
`stale`.

Two refusals keep a replica honest. A tree with a revision **lower** than the one the root already stands for
is rejected: the floor is taken both from the receipt and from the root's own signed head, so
a real store at a high revision protects itself at the very first synchronization, when it does not yet have a
receipt. And a store with **a different history under the same key** is named a divergence: two trees signed
with one key can be two different histories, and a copy that left the bytes that were already there
would assemble one channel out of two chains — the failure would surface later as a corrupt manifest and say
nothing about the machine having its own store. Removing the old one is a decision on somebody's production
host, so it is named and left to a person.

Distribution is done by `bun run release:replicate`: the publishing machine pushes the store to the declared
replicas. The staging on a replica starts empty every time and is assembled in two passes. Objects go first,
by `rsync -rlpgoD --size-only --link-dest=<originRoot>/objects`: an object is named by its digest, so a name
and a size the store already holds are those bytes and cost a hard link, whatever time the store gave the file
when it copied it. The rest of the tree (channels, manifests, revocations) is small and goes by
`rsync -a --link-dest=<originRoot>`. After adoption the staging is deleted. Adoption reads the
staging and copies into the store, so shared inodes are not written through; `stagingRoot` must be a path
separate from the store with a parent.

The replica runs the owner source installer only on an approval (`node-owner-source-approval/v1`)
that names its bytes, and the carrier does not issue such an approval. It is frozen by the release owner
with the `approve` stage (`scripts/release-owner-approval.ts`): it reads the just-signed origin
with its trust key, refuses if the channel head is not the sealed version or was not built from the
sealed candidate, and puts `owner-approval.json` and the `owner-installer.tgz` it names beside the
transaction record (`<stateRoot>/<version>/`). The `replicate` stage reads them with the `--owner-frozen` flag;
a manual call still names the `--owner-approval`/`--owner-installer` pair explicitly.
The direction is a fact of reachability, not a preference: the publishing machine can open a session to the
nodes, the nodes cannot open one to it, and a pull scheme would work on the machines that need it least. The
list of hosts lives on the machine (`/etc/stitchdevkit/replicas.json`), not in the repository: a list of hosts
in the sources is wrong from the first move.

A node without incoming SSH can be declared in the optional `pullReplicas`:
`{ "socketPath": "/run/owner-wire.sock", "timeoutMs": 50000, "nodes": ["portable-node"] }`.
This is the publisher's configuration, separate from the SSH `replicas` list. The `replicate` stage calls
exactly `devkit-update` at each such node through the installed Wire client; paths,
shell and additional arguments are absent from the declaration. The node uses its own
source, trust key, native updater and check of the signed origin. The answer is accepted
only when the version and the release digest match the independently frozen owner approval,
with a confirmed plane version and an inventory without errors. The publication itself is already sealed
before this call; a successful repeat of the same version is idempotent.

`offline` gives a separate `deferred`: online delivery is not claimed; after returning
the node catches up by its own installed schedule. A timeout with an unknown
outcome, a policy refusal, a truncated answer and a different digest are stage errors, without a blind
repeat. `--no-update` does not call pull nodes. A time of up to a minute is checked for an available
node, not promised for a sleeping laptop.

The trust key is carried over only with an explicit `--install-trust-key` — a root
of trust delivered by the same carrier as the data is a root of trust only because
somebody decided so.

## Revocation, retention and recovery

`stitchdevkit-origin revoke` creates a signed immutable marker only for an existing verified
release digest. After that new reads return `revoked`; objects are not deleted until
`retentionUntil`. Automatic deletion is absent on purpose: retention is a minimum, not
a promise to destroy audit evidence.

The transaction state root lives by a different rule, because it keeps not the publication but its trace.
A finished transaction keeps its record — journal, state, bounded logs, receipt and `mirror.json` —
and gives back its scratch: the local clone, the gate HOME and the three read-backs with which the origin,
staging and mirror were checked. Each read-back proved exactly one step, the proof is recorded as a comparison
of digests, and the compared bytes are content-addressed in the origin; a fourth copy adds nothing to the receipt.
The `assets` are given back after `mirror.json`; for an owner without a mirror and for an archived attempt, at once.
A repeated mirror materializes the exact-version suite from verified signed-origin objects,
so deleting the transaction assets does not change the ability to verify and deliver again.
The temporary staging/download copies of each mirror run are deleted in its `finally`.
The sweep runs at the start of the next transaction, so it is paid for by the run that needs the
space. Measured on this project: 176 verified transactions held 1.06 GB of copies against 83 MB of clone
and cache that the previous sweep already took — the named part stopped growing, the unnamed one
became the growth.

A backup is a filesystem snapshot/copy of the whole origin root together with the public key. The private key
is kept and backed up separately. A restore counts as successful only after a `stitchdevkit-origin read` of the
exact version + expected digest and a materialization/verification of the suite and the source. The release
smoke performs this cycle on an isolated copy of the origin; the absence of GitHub credentials and network
calls on the read path is the normal mode.

The GitHub workflow `mirror.yml` runs only after `release-verified`, gets the canonical receipt
digest and checks the remote annotated tag and the three exact assets. A mirror outage does not roll back the
internal release and can be reconciled later.

The repository `CI` workflow is likewise an optional witness: it runs for pull requests or explicit
manual dispatch only. A push to `main` does not allocate a GitHub runner, and provider billing or
capacity failures therefore cannot impersonate a canonical release failure. Signed internal-origin
publication, stable promotion and verification do not consume a GitHub Actions verdict.

The owner-side `bun run release:mirror` first re-checks the signed receipt/internal origin,
pushes the exact local annotated tag object, publishes the exact three assets and keeps a durable
`mirror-pending|mirrored`. The workflow only re-checks the already created mirror and never creates
a tag object of its own.

## Bounded owner observation

Canonical transaction transitions additionally project into an append-only owner lane beneath
`<stateRoot>/observation/`. Every event carries an opaque `crt1_*` cursor, global owner sequence,
invocation/version/SHA/intent identity, exact transition lineage, immutable planned stages and only
the digests known at that stage. `eventKind: transition|terminal|mirror` makes terminal facts and
mirror projection revisions distinct from the canonical stage transition they reference.
Controller `identity-incomplete|failed|fenced` outcomes are stored
durably beside their transaction and reconciled into the same lane. Observation failure is recorded
best-effort and never changes tag, origin, channel or receipt verdict.

The DEV installation compiles the owner reader into one immutable versioned command set and moves
its `current` link atomically. Each fixed command reads `/etc/stitchdevkit/release-owner.json`;
callers cannot select a root, version, repository, key, path or command:

```bash
stitchdevkit-release-observation-read [--after CRT1] [--limit 50] [--max-bytes 262144]
stitchdevkit-release-receipt-read --cursor CRT1 --digest SHA256 --invocation UUID
stitchdevkit-release-log-read --cursor CRT1 --digest SHA256 --invocation UUID
```

The same owner installation publishes `stitchdevkit-release-operator` for declared internal-release jobs.
`bun run release:owner-install` is the argument-free root boundary that publishes these exact names
under `/usr/local/bin`; repository scripts remain implementation entrypoints, not a transport API.

That boundary stays OUTSIDE the canonical transaction, and the project status is what watches it.
Compiling the owner commands is work the release verdict does not depend on: a reading surface
cannot make a published suite more or less verified, so a transaction that could fail there would
fail for a reason unrelated to what it decides. And the failure the step actually has is not
forgetting — it is forgetting silently: 0.93.0 shipped while `current` stayed on the generation
before it for forty-four hours, and every line of the status command read `ok` because none of them
looked at an installed generation. A manual step a machine reports on is a different thing from a
manual step nobody measures.

So the surface is declared by two rules a node answers for itself, and `bun run status` asks both.
A node holding `/etc/stitchdevkit/release-owner.json` owes these owner commands at the published
channel version — the published version and not the working tree's, because between releases the
tree is deliberately ahead of the fleet. A node that does not hold that profile owes their absence:
the commands read it and cannot run without it, so publishing their names there leaves entries
in `/usr/local/bin` that answer a caller with a stack trace. Both states are compared against what
`current` resolves to rather than against the newest version directory, and against what the
installed set says about itself in `installation.json` — a directory name is a claim, and a claim
that disagrees with its own manifest is reported rather than believed.

Timeline reads are bounded by items and bytes and return typed `ok|expired-cursor|gap|
corrupt-record|unavailable`. Receipt reads correlate the retained event with exact invocation,
digest and channel evidence before returning either historical receipt v1 or current receipt v2.
Log reads resolve only one of the three fixed gate commands from the event's signed v2 evidence,
verify stored digest, and page bytes that were redacted before bounded durable retention, with an
opaque resume cursor. Mirror state is
an orthogonal `disabled|mirror-pending|mirrored|mirror-failed` projection and never changes
`release-verified`; every retry has a distinct projection digest, so pending/failure cannot hide a
later verified mirror.
