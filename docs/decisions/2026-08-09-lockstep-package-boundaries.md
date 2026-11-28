---
title: Lockstep release with three package boundaries
description: The decision to release DevKit under one version while keeping dist, release and quality as separate packages.
type: decision
status: outdated
created: 2026-08-09
updated: 2026-11-24 22:44 +08:00
---

# Decision

We keep three package identities and release them under one lockstep version, one tag and
one suite manifest. A single package is rejected: it would still have to be installed into the
root and into the isolated release boundary, and a quality-only consumer would pull in the
release engine. Independent releases are rejected: they bring back peer drift and a manual
vendoring order.

The single root quality config applies the workspace preset by a direct path. So the former
cross-repository cycle "dist cannot depend on quality" does not exist: no package dependency is
created for linting.

The decision is superseded: [one SDK package with ordinary dependencies](2026-10-12-single-package-with-ordinary-dependencies.md).
