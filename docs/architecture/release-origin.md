---
title: Internal release origin
description: A signed content-addressed origin for GitHub-independent delivery of the StitchDevKit suite and the source snapshot.
type: architecture
status: active
created: 2026-08-22
updated: 2026-12-02 13:10 +08:00
---

# Internal release origin

## Boundary

The internal release origin delivers an already built StitchDevKit suite and the corresponding full source
snapshot. The existing three-file suite manifest remains the canonical package identity. The origin manifest
adds delivery provenance and does not replace package manifests, the consumer receipt or the release verdict.

The origin is an ordinary owner-controlled filesystem root. A production target sees it as a local read-only
directory or a mounted/replicated volume; the code assumes no URL, GitHub API, registry protocol,
SSH or shell. To a reader of the origin a GitHub Release is a mirror, chosen only explicitly.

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

## Writing an origin

`bun run origin:publish` writes one tagged DevKit version into an origin:

```bash
bun run origin:publish <origin-root> --private-key <pem> --producer <id> \
  --tag vX.Y.Z --expires <ISO> --retention <ISO>
```

It packs the suite of the exact tag (`pack:release`), archives the source of the tag with
`git archive`, stages both under the producer's key (`stageReleaseOrigin`) and promotes the staged
manifest onto `stable` (`promoteReleaseOrigin`), which checks it under the public half of the same key.
The command accepts no other source: the suite, the source and the version all come from the tag.
DevKit's own public release does not write an origin; it publishes signed GitHub Release assets and
npm ([release-suite.md](release-suite.md), "Publishing a release").

## Trust root

A producer key is not created or rotated automatically. Before the first publication a recoverable
rotation is allowed only when the origin is empty and a filesystem scan finds no consumer copies of the
previous public key. The producer keeps the previous public key and a root-owned transition statement
with the old/new `keyId`, the reason and the first effective channel revision; the new revision then
cryptographically pins the new producer key. After the first publication an ordinary rotation requires a
separate signed continuity contract and cannot use this bootstrap procedure.

## Reading an origin without GitHub

Production/consumer fetch without GitHub:

```bash
devkit-update /path/to/consumer --dry-run \
  --origin /srv/stitchdevkit-origin \
  --trust-key /etc/stitchdevkit/origin-public.pem \
  --tag vX.Y.Z \
  --digest <expected-suite-digest>
```

Without `--tag` the signed `stable` is read. An internal refusal ends the command before the consumer
transaction; there is no other place a suite is read from. A receipt written by an earlier updater
that took a suite from a GitHub Release still reads, with the origin it recorded (`github-release`).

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

Remote nodes update from signed GitHub Releases: each node configures the source once via
`devkit source --github-releases <owner/repo>` and updates itself through `devkit update` and its
scheduled update timer (`SHA256SUMS` + Ed25519 `SHA256SUMS.sig`). `replicateReleaseOrigin` verifies
local or offline origin copies against an explicit public key.

## Revocation, retention and recovery

The internal `origin` package entrypoint (`entrypoints.origin` -> `revoke`, not linked into `node_modules/.bin`) creates a signed immutable marker only for an existing verified
release digest. After that new reads return `revoked`; objects are not deleted until
`retentionUntil`. Automatic deletion is absent on purpose: retention is a minimum, not
a promise to destroy audit evidence.

A backup is a filesystem snapshot/copy of the whole origin root together with the public key. The private key
is kept and backed up separately. A restore counts as successful only after a read (`readReleaseOrigin` from `stitchdevkit`, or `entrypoints.origin` -> `read`) of the
exact version + expected digest and a materialization/verification of the suite and the source. The release
smoke performs this cycle on an isolated copy of the origin; the absence of GitHub credentials and network
calls on the read path is the normal mode.

## Owner transaction records

DevKit no longer reads the records a root-owned owner transaction left on a node: no node carries an
owner profile any more, the publishing node holds no such records, and the reader, its contract and the
closure of a dead transaction in `node-abandoned-runs` were removed in 0.298.0.

DevKit's own release writes no such records. It writes its runs to the publication journal
through `conductPublication`, like any publisher ([release-observation.md](release-observation.md)).
