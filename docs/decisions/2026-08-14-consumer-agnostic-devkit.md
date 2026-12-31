---
title: DevKit remains consumer-agnostic
description: DevKit validates its public contracts without discovering, cloning, dispatching or tracking repositories that install it.
type: decision
status: accepted
created: 2026-08-14
updated: 2026-12-29 16:49 +04:00
---

# DevKit remains consumer-agnostic

## Decision

StitchDevKit knows only its package contracts, suite format, generic project declaration and
neutral fixtures. It has no registry of consumers and no workflow, credential or command that
discovers, clones, dispatches, gates or measures repositories that happen to install it.

A DevKit promotion is self-contained: exact-SHA CI, package tests, generic integration fixtures,
release smoke, seven-asset verification, immutable tag creation and published-byte verification.
Its success never depends on the current branch, environment, secrets, gates or availability of
another repository.

Each consumer independently decides when to adopt a suite. Its own repository owns the receipt,
approval pin, Quality evidence, application gates, release plan and production proof. A consumer
failure may report a generic contract defect upstream, but DevKit reproduces that defect in a
neutral fixture and fixes the public package; it does not retain the reporter's identity or turn
the reporter into permanent release infrastructure.

## Forbidden coupling

- Consumer repository names, branches, hosts, ports or environment schemas in DevKit code/config.
- Fleet registries and matrices of known adopters.
- Cross-repository clone, dispatch or status checks from DevKit CI or promotion.
- Consumer credentials, production secrets or synthetic copies of consumer environment variables.
- Rewriting consumer-owned approval pins on DevKit's behalf.
- DevKit backlog items whose acceptance requires a named consumer deployment.

Internal research and requester evidence stay outside the source checkout. Runtime code,
technical documentation, reusable templates and release acceptance remain identity-free.

## Verification pattern

Compatibility is proven at the public boundary:

1. Unit and contract tests cover schemas and failure semantics.
2. Neutral disposable fixtures install the packed archives through the same public commands.
3. Release smoke verifies the exact seven-asset suite produced by the candidate SHA.
4. Promotion re-runs those self-contained gates before creating an immutable tag.
5. A consumer verifies adoption and production behavior in its own repository and lifecycle.

This split prevents circular ownership: a library proves what it publishes; an application proves
how it uses the library.
