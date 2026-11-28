---
title: StitchDevKit
description: One package with its own dependencies and separate APIs for delivery, production release, quality and lightweight runtime integration.
type: vision
status: active
created: 2026-08-09
updated: 2026-11-29 05:54 +08:00
---

# Vision

## Role in the Stitch ecosystem

StitchDevKit exists so autonomous coding agents and human operators share one verifiable
engineering workflow across repositories and hosts:

- **[StitchMux](https://github.com/max-listov/stitchmux)** is where agents run and coordinate.
- **[StitchKit](https://github.com/max-listov/stitchkit)** supplies the typed TypeScript and Bun
  blocks agents build applications from.
- **StitchDevKit** keeps agents from making silent mistakes and organizes their work — enforcing
  quality policy, backlog and passport contracts, exact-SHA release transactions, shared node run
  admission, and structured read-only observation of live runs, releases and runtime state.
- **[StitchWire](https://github.com/max-listov/stitchwire)** connects the nodes in the fleet into a
  single private mesh so every execution host is reachable without ad-hoc SSH glue.

DevKit exposes typed, transport-agnostic contracts (`stitchdevkit/quality/*`,
`stitchdevkit/release/*`, `stitchdevkit/runtime`) so any external observer, control plane or UI can
read exact run progress, release verdicts and runtime ownership without coupling to DevKit
internals.

## Library and package architecture

StitchDevKit is one library, `stitchdevkit`, with one lockstep version and the public sections
`/release`, `/quality`, `/runtime`. Distribution, production release and quality remain
independent modules inside one owning package. One installation delivers the tool's required
dependencies; the application must not declare DevKit's internal libraries or a shared
dependency provider.

The tool's StitchKit and Ky are declared as ordinary exact dependencies, while Zod is taken from the application as a peer (`^4.6.7`): the public schemas are the same Zod objects the application builds its own from. The package manager
owns the transitive graph and placement; DevKit verifies its own signed bytes, the exact pins
and the actual module resolution. Bare imports use the original exports. The application's
StitchKit is chosen by the project on its own: another version, or no library at all, is
acceptable. Global overrides that change the tool's pins receive an honest refusal.
Self-containment is needed for standalone executable outputs, not for the SDK installation.

Application integration is the structural snapshot protocol v1 and the native-free `/runtime`.
The helper keeps the release identity, atomic snapshot delivery, heartbeat and a finite
shutdown; it does not load the operational release engine or a second native loader. Native
packaging belongs to the installation that the program's entrypoint imports. The standalone
updater has a separate output builder; its full JS/native graph enters the archive and the
retained runtime digest. Browser, runtime and operational imports are qualified separately by
positive and negative controls.

A consumer may install the same single artifact in several independent installation
boundaries. The receipt names one package and all declaring package files; the physical
installation of the application and that of the release tooling need not coincide. One updater
transaction updates the manifests/locks, the suite and the receipt-owned assets in all declared
boundaries, verifies the installed graph and keeps a rollback when dependency installation or
its verification is refused.

The current release is one tag `vX.Y.Z`, one GitHub Release, one suite manifest, one tgz and
one artifact manifest with the exact source SHA. Historical three-package suites/origins/receipts
are read strictly for evidence and migration. The current producer does not release the former
package set, and new imports have no legacy aliases. A consumer's first source cutover is
explicit; the manifest migration does not rewrite application code and does not declare an
unprepared consumer verified.

An old updater does not understand the new package set before delegation. So the owning
publisher first installs the new reader/controller through an independently verified source
boundary, and then the regular consumer update runs. Old signed bytes, receipts, retained
workers and frozen publication events do not change. After vendoring, the consumer needs no
access to the private source repository.

New suites and the corresponding source snapshot are also published to an owner-controlled
signed content-addressed origin. Production receives the exact promoted inputs by trusted key and
digest without GitHub in the critical path; GitHub remains a mirror, a CI witness and an explicit
fallback recorded in the consumer receipt.

A version number must answer the question "what changed", otherwise it is not needed. There is
one rule: a change of contract — of the node profile, of the consumer declaration, of the
package's public surface — moves the minor, and the suite artifact identity moves with it.
Everything else is a patch. So the question "in which version did such-and-such a capability
appear" is answered by the number, not by reading the whole CHANGELOG.

The practical sense of the rule is seen from the consumer's side: the number answers the
question "is the upgrade mandatory". An upgrade invalidates the consumer's prepare cache and
cools both lockfiles, so a rare meaningful minor is cheaper than a frequent patch that the
consumer must review anyway.

A new package identity starts a clean epoch. New package names do not reuse an old
`name+version` for different bytes.

A project in any language keeps its tasks and journals with DevKit just as fully as in Russian
or English. The core speaks in the canonical keys of the markup (`plan`, `acceptance`, `done`,
`verified`, `moved`), and the words come from the vocabulary that the repository's passport
declares: by the name of a ready vocabulary supplied by DevKit, or by its own object of labels
in any language and script. The library does not guess the meaning of human prose: what a rule
needs to know is expressed by structure or by a fact of the repository. Texts to the operator
are English by default and take the presentation vocabulary from the node. Everything else that
DevKit writes and supplies — its code, messages, documentation and templates — is in English.

The whole monorepo, the SDK included, is linted by the quality preset by path. The former ADRs
about cross-repository lint/dependency cycles are closed as having lost their reason.

The next release boundary keeps the same global exact SHA, but stops paying for a full monorepo
build for every change. The consumer-owned component graph chooses a selective plan;
digest-bound prepare caches, dependency waves and a sealed candidate rule out repeated
preparation, and production builds only the chosen components, activates them atomically and
runs the probes. Planned gates always run on the immutable candidate itself: a local attestation
speeds up developer feedback but does not replace release evidence. The operator contract is one
deploy call with a structured result. The warm hard SLO stays 60 seconds for backend-only and
180 seconds for the full monorepo; the cold, prepared-activation and mixed paths receive separate
bounded budgets, chosen only by the actual cache/candidate evidence.

Every invocation may carry a sealed human-authored intent and bounded work-item snapshots. The
verified receipt binds them to the exact attempt, source SHA and candidate digest; a commit
subject, a closed backlog file and nearby timestamps are not used as proof of delivery. The
process timeline separately names the completion, the observed traffic switches and the stops of
old processes, and leaves an unknown boundary unknown.
Producer-authored transition evidence separately binds `created`/`resolved` events to the exact
interval between the predecessor/current release identities. Only a complete interval proves a
zero count of events; a missing source stays unknown/incomplete and is never derived from the
current snapshot.

On every execution node the engine also owns one manifest-authorized operator surface. A node is
not a source or a target forever: publisher, executor and signed origin are roles of one
invocation, and the project environment and placement are chosen by a typed profile. An editable
workspace is always separated from immutable compiled serving releases; the publication of any
exact revision builds a new candidate and never changes active bytes in place. The component plan
classifies rebuild/reuse/unaffected explicitly, so unchanged outputs and processes are not
touched.

The standalone `apps` on production aggregates only registered active runtime manifests, while an
explicit transitional profile on development/macOS projects a bounded PM2 discovery without
turning it into production authority. The command shows missing/failed
targets together with systemd/cgroup counters, and gives bounded logs, durable terminal-event cursors and an exact revision-fenced restart. Boot
reconciliation remains a oneshot on top of systemd, not a new application daemon or process manager.
Revision-bound units carry a typed cgroup/failure policy in their own digest and separately prove
its effective systemd state, so a drop-in override cannot silently change reboot semantics.
Sealed route declarations bind domains/listeners/upstreams to the target identity and are verified
through a fixed effective-config adapter. Revisioned node snapshots form a derived federated
registry; node-local manifests, catalogs and receipts remain the only runtime truth. The control
plane receives a small Publish/Progress/Logs surface by catalog selector and opaque cursor, without
SSH, a path or a shell. The same catalog feeds one durable node release feed: all application
lifecycle/verified events are replayed through a shared node cursor, and receipts/logs are opened
only by an emitted opaque reference, so a new application requires no new transport profile or
project-specific reader.

The Managed Application Runtime brings StitchKit applications into the same pipeline through a
versioned application passport: standard component gates/build, immutable artifact binding, an
explicit `pm2` or managed systemd target and bounded sanitized application-state evidence. The
size of an application is not part of the contract. The provider-neutral `ApplicationSnapshot` is
the canonical state boundary, and the HTTP managed-server is only one compatible adapter. The
lightweight runtime subpath receives the engine-owned immutable passport from the activation
environment, subscribes to the StitchKit application and atomically publishes the latest snapshot
without consumer-owned path/schema logic. Missing readiness or lifecycle evidence stays `unknown`;
runtime discovery never becomes desired state.

The reference consumer declares the application identity, outputs, probe and placement exactly
once: DevKit derives the project, component graph, process activation, runtime manifest,
observation and passport from this declaration. A read-only first-host readiness before transport
shows all missing/conflicting host facts in one typed result, but provisions nothing. The public
reference conveyor proves the full chain adoption → immutable release → persisted observation →
restart → next revision → rollback for the transitional PM2 and the canonical managed systemd,
keeping the low-level API for non-standard projects.

The execution node owns **placements**: `projectId × deploymentId × environment`, port
reservations, supervision and deployment removal. A reservation is idempotent and authoritative:
the registry determines ownership, an occupancy probe gives evidence, a code rollback does not
move the port. By default the project remains the only writer of its nginx vhost, including
maintenance, WebSocket/SSE and proxy semantics. The node independently checks the declared
domains, listeners, paths, upstream, TLS certificate/key references and owner conflicts.
`serving` means that the verified bindings match the declaration and the target is running; it is
not proof of DNS, of external availability or of every application scenario. An ambiguous
configuration stays `unknown`. Generation by the node is available only by an explicit grant for
a specific deployment and set of domains: `includeRoot`, the TLS owner and the logging owner do
not by themselves permit writing. In this mode the fragment is built from the reservation, and
application and rollback keep the shared reload lock, the nginx check and CAS. A deployment
without an HTTP listener and route is a full state.

There is one vocabulary for the whole fleet: **source · build · artifact · bind · binding ·
deployment**, the formula is `build(source, declared inputs) → artifact` and
`bind(artifact, bindings) → deployment`, and `release` remains the only verb of a rollout. An
uncommitted tree is rolled out as a sealed snapshot `sealed(sha, base, parent)`, so source always
has an identity. The word `deployment` names a placement on a node; the machine-independent
triple `projectId × deploymentId × environment` remains a technical name in the code and does not
become a separate vocabulary term — fewer words, fewer problems.

Identity is split into three levels, and each answers its own question: `sha` names the source,
`release-identity` the source and the declared build inputs minus the binding, `artifact-identity`
the same bytes together with the platform and the runtime version. The build mode is declared by
the project and may be redeclared by a deployment, because portability is not a property of the
source alone: `build-in-place` remains the default and a full mode with a recorded boundary,
`portable-artifact` deprives the build of an opaque environment file and rejects an artifact that
carried a value of the place away with it, naming the input. The node does not pretend that it
built something portable and does not pass off someone else's proof as its own: the gates of a
build that depends on this machine run here, and a run on the hosting provider remains a witness,
not an authority.

A build has three categories of inputs, not two. Besides code and values of the place there is
**data read during the build**: pages prerendered from a database are the ordinary case, and
moving the environment out does not solve it, because the content of the database is not a
binding to the place. Such data is declared and pinned by a digest that enters `release-identity`
on a par with the other declared inputs; undeclared data is rejected by name in both directions.
So the gate's claim is narrowed to what can be verified — "no undeclared input", not "always
portable". There are exactly three legitimate answers to "the bytes depend on data" — runtime
rendering, a declared snapshot and generation on the node by an existing release step — and the
project declares which one it has chosen.

A running project is observed in **epochs**, and an epoch is a journal, not a subsystem: a
Markdown file in the project's repository (a header, the epoch's releases, slices with a single
heading form) plus one machine reference point on the host, written by the same command that
opens the epoch. The audit is carried out by an agent at the owner's command; DevKit supplies the
`epoch` commands, the collection of the window from the project's logs, a safe reset of the
project's logs by a confirmed list of files, the check of the journal's format and the project
templates, but it keeps no history of its own, holds no resident writer and does not launch a
model by itself. "A month without new errors" is not an opinion but the number `daysClean` from
`epoch status`. How it is built — [observation epochs](architecture/epochs.md).
