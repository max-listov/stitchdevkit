---
title: Explicit component publication and retained process identity
description: Publication intent, serving baselines, immutable composition and mutation boundaries for selective application releases.
type: architecture
status: active
created: 2026-10-07 20:18 +07:00
updated: 2026-12-17 09:31 +04:00
---

# Explicit component publication

```bash
bun run deploy --component web --component tma
```

Repeated `--component` options form one sorted, nonempty set. The SDK uses
`DeployRequest.components` and `resolveDeploymentPlan({requestedComponents})`.
Without a set, impact chooses the applications; `--force-full` selects all enabled
applications. Combining it with an explicit set is refused.

`componentGraph` is mandatory for the single-command publisher. Missing graphs,
unknown targets and targets marked disabled or unavailable fail before calendar
version preparation, tag creation or runtime mutation. Disabled and unavailable
targets must declare a reason in `publication`; nodes with no outputs or processes
are check-only by default. An undeclared native publisher is not inferred from a
directory or a Rust manifest.

`plan.selection` separates requested, affected, checked, published, retained and
disabled components. A changed shared check node can select checks without becoming
an application publisher. When a selective diff changes only check-only nodes,
`plan.components` is legitimately empty (`[]`): `CandidateCompositionSchema.components`
accepts the empty tuple `[]`, `prepareProductReleaseVersion` records a check-only stub
without dropping or misclassifying Keep a Changelog category headings (`### Added`,
`### Fixed`, and sibling headings), and `prepareDeploymentCandidate` seals the
check-only candidate so source gates run without fabricating a dummy component.
Dependencies do not silently expand an explicit publication
set: when a changed dependency cannot be proved compatible with retained applications,
`ComponentSelectionRefusal` names the required components and rejects the release.
The consumer must declare a correct graph; this engine does not invent compatibility
evidence or waive dependency checks.

The sealed `selection.liveMutations` must agree with the selected processes, database
impact and content actions. An independent web-only publication builds and activates
web while retaining backend and worker. Pending database files owned by another
component do not invoke migration or seed. No content action outside the selection is
executed. Native channel publication is currently unavailable. Verification may still
read retained services and run affected-component checks; checking is not publication.

## Serving baselines

The planner reads a bounded projection of the existing process activation record:
source SHA, immutable release root, output digests and runtime generation digest.
Environment values are excluded. Deferred component and dependency inputs are compared
against the process's serving SHA, rather than only the most recent global release SHA.
What a release writes about itself is metadata, not an input: the declared release
manifest when only its `version` field changed, and the unit changelog. Dependency,
workspace and script edits of a manifest remain inputs. A component that reads one of
them claims it and it is no longer metadata: the changelog by `inputs` or
`runtimeInputs`, so an application that serves its own changelog is published when it
moves; a manifest by `runtimeInputs` only, because an `inputs` glob covers a member
manifest without reading its version. A path claimed only by `runtimeInputs` has no
owner and makes the release full. A manifest is metadata only if it is version-only
against every serving revision. A commit whose only changes are metadata plans as a
no-op, unless build inputs or content escalate it to full. The plan lists these paths as
`releaseMetadataPaths`, apart from `controlPlanePaths`, which name only the release machinery.
Declared executable paths take precedence over their surrounding tooling directory.

A partial publication requires known retained process identities. A dispatcher that
cannot read production has an unbound draft; the target resolves the authoritative
plan. The serving composition is checked again on admission. A changed composition
refuses the old plan. The exact already-verified plan may be repeated; another plan
cannot reuse its identity.

## The environment file a reused output was built with

A build in place links the deployment's environment file into the candidate before its install and
builds, and a build such as `next build` writes what it reads there (`NEXT_PUBLIC_*`, and anything
else it reads) into its client and server bundles. A reused output therefore keeps the values the
file held when it was built. Choosing components by the changed paths alone, a release that touched
no frontend path after an operator changed the file kept serving the bundle built with the old
values, and nothing said so: built with one set of values and run with another, a Next application
stops resizing images and uses a third-party key from build time, and neither the browser console
nor the server log mentions it.

So every release records, in its metadata, the environment file each output was built with
(`outputEnvironmentFiles`): the SHA-256 of the file's bytes, `absent` when there was no file, or
`not-linked` for a build that had no link to it (a portable artifact, or bytes delivered from
elsewhere). An output the candidate builds gets the state the build saw, read before the builds and
again after them; a file that changed in between refuses the candidate, because its outputs may hold
either version. A reused output keeps the record of the build it came from. A record never holds a
value or a name: only the digest, and the path in the lines that name it.

The serving projection carries the record with the composition and, read on the node beside it, the
state of the environment file now (`environmentFile` of the production identity; a file that exists
and cannot be read refuses as `serving-composition-environment-unreadable`). The plan compares the
two for every retained component with outputs. A component is rebuilt when one of its outputs was
built with another file, and also when nothing records what one of them was built with while the
project builds in place: a release prepared before the record existed cannot say its build saw the
current file, so the first selective release after the upgrade rebuilds it once, and the record
holds from then on. An output recorded as `not-linked`, and every output of a project that builds a
portable artifact, is reused whatever the file holds. The rebuilt component becomes an affected one,
so its outputs leave `reusedOutputs`, its builds run, and a Next output is built at the stable build
workspace like any other. A commit that changes no runtime path plans a selective release of those
components rather than a no-op.

The plan names each such component in `environmentFileRebuilds` (`component`, `cause`: `changed` or
`unrecorded`, `rebuilt`) and prints one line for it:

```text
→ environment file <path> changed since the build of <component> that would be reused: rebuilding it
→ no record of the environment file <path> the build of <component> saw that would be reused: rebuilding it
```

An explicit `--component` set is the operator's strict publication set and is not widened: the
stale component keeps serving, `rebuilt` is `false`, and the line says how to rebuild it (`…, which
the explicit selection keeps serving: add --component <component> to rebuild it`). A plan made
without a serving composition, or without the state of the file, reuses as before. The plan does not
seal the file's state, so a change made between the plan and the prepare is the next plan's to see.

A prewarm that built the candidate keeps the state of the file its builds saw (`prebuilt`), and the
digest of the build environment it is resumed under covers that state. A prewarm built before the
file changed is discarded and the candidate is prepared again from sources, with the line `→
re-preparing prewarmed candidate (prebuilt-candidate-unusable: the build environment changed since
the prewarm built the candidate: the environment file <path> changed; prepare a fresh candidate)`.

## Immutable composition

Output identity is process-scoped. Two processes can name the same relative launcher
path while serving different SHA/root/digest bindings. Retained process outputs stay
in their original roots; they are not copied over a newly selected launcher. Historical
flat output identities remain readable.

Prepared candidates and prewarm markers seal the plan digest. A different selection
for the same source identity is refused before rebuilding or changing that directory.
New explicit calendar compositions receive new version commits and exact tags even
when application source bytes are unchanged. Resuming an existing engine invocation
uses its exact SHA and sealed plan; starting a new named composition creates a new
calendar identity.

Rollback restores the recorded process composition, including bindings to older roots,
and verifies the root and output digests before activation. Automatic recovery restores
only the failed selected processes. Garbage collection keeps every serving process
root; retention may honestly exceed its configured generation count while such pins
remain. Stale bindings and missing or changed bytes refuse reuse.

No latency reduction is promised by these contracts. Release receipts retain stage,
command and reuse timings so the resulting critical path can be measured.
