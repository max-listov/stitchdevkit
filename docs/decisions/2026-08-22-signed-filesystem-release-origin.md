---
title: Signed filesystem release origin
description: Chooses an owner-controlled content-addressed filesystem origin as the GitHub-independent source of StitchDevKit release inputs.
type: decision
status: accepted
created: 2026-08-22
updated: 2026-12-29 16:49 +04:00
---

# Signed filesystem release origin

## Context

A GitHub Release publishes the verified seven-file suite, but it remains the only network place
from which the updater receives a new version. A production release must not depend on the GitHub
API, Actions, Release downloads or the GitHub git transport after promotion.

There remains one source of truth: the existing suite manifest binds three package artifacts to the
exact DevKit source SHA. The internal origin adds a delivery envelope, not a second package
manifest.

## Decision

Use an owner-controlled filesystem origin that the production target reaches as a local or
mounted read-only directory:

- immutable objects are stored content-addressed by SHA-256;
- a signed Ed25519 release manifest binds the seven-file suite, the full source snapshot, version,
  source SHA, suite digest, producer key identity, expiry and retention boundary;
- staging is not reachable by the reader; promotion atomically creates the immutable version
  manifest and only then replaces the signed `stable` channel pointer;
- the consumer must trust an explicit public key and may additionally pin the expected suite digest;
- revocation is a signed version marker; the object bytes are kept until the retention boundary for
  audit and disaster recovery, but the reader refuses materialization;
- the receipt records the origin kind, the release-manifest digest, the suite/source digests and the
  producer key id.

The filesystem is chosen as a transport-neutral primitive: one and the same contract works on a
local disk, a read-only mount, a replicated volume and an object-store mount. It requires no new
registry daemon, port, URL or vendor control plane. A backup copies the whole origin; a restore
accepts it only after signature/object verification.

## Rejected options

### Git mirror or GitHub cache

The Git transport still leaves the forge in the critical path and gives no atomic set of suite +
source + promotion metadata.

### OCI/package registry

A registry adds a separate identity, auth, tag mutability and availability boundary. StitchDevKit
needs no generic artifact execution or dependency resolution: content-addressed files and a signed
manifest give a smaller and verifiable surface.

### Unsigned shared directory

Filesystem permissions protect the writer boundary, but do not allow a backup, a mirror or a moved
origin to be verified independently. The Ed25519 identity makes every promoted manifest portable and
verifiable without the producer secret.

## States and transitions

1. `absent` — the version is unknown to the reader.
2. `staged` — all objects and the signed manifest are verified, but the version is not yet addressable.
3. `promoted` — the immutable version manifest is published atomically; `stable` may point at it.
4. `revoked` — a signed marker forbids new reads while keeping the bytes for audit/restore.
5. `expired` — the signed expiry has passed; reads fail closed until a new promotion.

Partial staging, a corrupt object, a wrong key, a stale channel, a digest mismatch and an attempt to
republish a version with other bytes end in a typed refusal before any consumer or production state
changes.
