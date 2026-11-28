---
title: Local releases may defer exact-SHA publication during an origin outage
description: Keep network releases fail-closed while giving an explicit local hotfix one durable, reconciled publication-debt path.
type: decision
status: outdated
created: 2026-08-14
updated: 2026-11-24 22:44 +08:00
superseded-by: 2026-08-23-unified-exact-revision-publication
---

# Local releases may defer exact-SHA publication during an origin outage

## Context

The normal invariant is stronger than availability: production activates an exact SHA already
named on origin. That is correct for Actions and direct delivery, but it made an explicit local
hotfix impossible during a GitHub outage even though the production host already had the source,
lock and complete release state machine.

## Decision

Only `deploy --local` may continue when its exact `git push` or `ls-remote` verification fails.
It writes an atomic intent under `state/runtime/publish-intents/` containing the exact commit SHA,
target ref and creation time, and the structured result reports `status: deferred`,
`publishDeferred: true` and the real failure. Snapshot releases name their SHA-scoped snapshot
ref; committed releases name the configured branch.

Before a later local release may name another SHA, the engine reads every intent in stable order,
locates the exact object in the production repository or operator checkout, pushes it and verifies
the remote ref byte-for-byte. Any reconciliation failure blocks that later release. A successful
push removes only its own intent. Direct, Actions and dispatched modes never take this path and
remain fail-closed.

## Promotion boundary

Publication debt is source recovery, not version publication. It cannot create, delete or move a
tag, cannot manufacture main-CI or canary evidence, and cannot satisfy the promotion workflow.
Only the promotion transaction may create a version after its exact-SHA checks. Therefore a local
outage hotfix cannot produce a second SHA for an existing version or bypass tag immutability.

## Consequences

- One explicit local hotfix can finish while origin is unavailable.
- Continued outage blocks the next local release until the older SHA is published; debt cannot
  grow into parallel branch history.
- The release result and durable intent make the degraded state observable and recoverable.
- Network transports keep the simpler and stronger publish-before-release invariant.
