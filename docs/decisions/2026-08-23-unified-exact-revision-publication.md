---
title: Production changes publish one exact revision
description: Treat committed and captured workspace source as provenance variants of one publication transaction.
type: decision
status: accepted
created: 2026-08-23
updated: 2026-12-29 16:49 +04:00
---

# Production changes publish one exact revision

## Context

The previous control-plane language split ordinary releases from a special local emergency
kind. The engine never had two activation semantics: either source form becomes an immutable exact
revision, a sealed candidate and a verified activation. Naming a second release kind obscured the
revision boundary, encouraged caller-asserted safety scopes and made node-local execution appear
different from the canonical release path.

## Decision

The only mutation is publication of one resolved exact revision:

- `{ kind: committed, sha }` identifies canonical Git history;
- `{ kind: workspace-snapshot, sha, baseSha, parentSha }` identifies bytes explicitly captured
  before publication under `refs/devkit/snapshots/*`.

Workspace capture and publication are separate bounded operations. Publication accepts a caller
`requestId`, derives a canonical request digest and delegates durable retry ownership to the
executor. The same id and payload resolve to one invocation; the same id with changed payload is a
typed conflict.

Publication also fences the expected active SHA and always declares `forward-only`. An older SHA
cannot smuggle rollback through the publication action; rollback remains a separate authority.

`standard | expedited` is policy only. The sealed component plan owns scope and gate selection.
Standard executes all planned gates. Expedited may omit only declared deferrable gates and may not
omit gates for database or control-plane changes. Candidate sealing, activation safety and fresh
runtime verification are never optional.

Gate deferrability is declared with the owner gate definition and copied into the sealed plan;
the executor resolves that plan from owner config, and publication callers never submit a plan or
executed, omitted or deferrable gate lists. A fixed-root durable request store resolves accepted
retries before the mutable catalog boundary. Its delegate shares the durable request lookup, so a
crash after acceptance but before wrapper finalization recovers the same invocation; fsynced records
and kernel-held locks survive process and host restarts without duplicate launch.

Both source kinds expose one lifecycle:

```text
source-resolved → planned → gated → candidate-sealed → activated → verified → terminal
```

## Reconciliation and rollback

Committing workspace bytes does not prove equivalence. Reconciliation requires two verified
receipts for the same deployment identity and environment-profile revision with equal canonical
serving digests over sealed output trees and process-output bindings. The outcome is `pending`,
`divergent` or `reconciled`.

Reconciliation consumes only bounded cursor/digest/attempt references through the owner-bound
fixed-root reader. Publication source, policy, request identity, environment-profile revision,
sealed/execution plan digests and gate omission evidence are persisted with the auto or two-stage
deploy receipt and projected into `release.verified/v3`. The reader cross-checks event and receipt;
caller-provided bytes or a locally rehashed JSON document are not reconciliation evidence.

Reconciliation changes provenance knowledge only. It cannot activate code, change placement,
weaken forwardness or express rollback. Returning from a workspace revision is a separate full
verified publication. Rollback remains its own explicitly authorized transaction.

## Consequences

- Every execution node can capture and publish locally without editing serving bytes.
- Source provenance no longer creates separate release behavior or operator buttons.
- Dirty bytes become deployable only after an immutable identity exists.
- Git remains canonical history, while serving-byte equivalence is proven from runtime evidence.
- The superseded deferred-publication decision remains readable as history but is not current
  terminology or API guidance.
