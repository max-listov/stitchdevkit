---
title: Managed application runtime
description: Canonical release passport, component gates and bounded application-state projection for managed StitchKit applications.
type: architecture
status: active
created: 2026-08-23
updated: 2026-12-08 09:40 +04:00
---

# Managed application runtime

## Boundary

During verify the exporter may already be serving the new SHA while the published manifest still
describes the previous one. The projection accepts such a state only with a live release control
in the verify stage with the same SHA, current → the exact immutable candidate, and a verified candidate
passport (deployment, application, target and the declaration's digest). Another SHA, a missing
state, a dead control, a wrong digest or current leaving releases get no leniency.
The published passport remains the authority outside this bounded window; a rollback uses
its own exact passport. There is no fictitious readiness instead of the exporter state.

`readApplicationRuntimeContext` from `stitchdevkit/runtime` distinguishes `local`
(all four engine identity env are absent), `managed` (all are valid) and `invalid`
(a partial or damaged set). An empty string does not mean local.
The publisher uses the same parser, but additionally verifies the immutable passport,
the application identity and a bounded regular file. Valid env being present does not by itself
prove that the passport is genuine. Atomic state publication and file/directory sync are kept.

The preset brings one Bun/Node process into the normal DevKit component and runtime-manifest
pipeline. It does not create a second deploy engine or make DevKit own application lifecycle.
StitchKit owns process-local admission, shutdown and its public application schemas; the project
owns readiness, secrets and durable data; DevKit binds those facts to an immutable release and
projects only fixed sanitized fields. The canonical provider-neutral boundary is
`ApplicationSnapshotSchema`; HTTP managed-server lifecycle is a compatible provider adapter, not
the managed application runtime abstraction.

`managed-application-runtime-declaration/v1` names one application, component, release process,
artifact set, readiness probe and runtime target.
`createManagedApplicationRuntimeComponentPreset` derives three ordinary Bun gates (`check`,
lifecycle conformance and tests) plus one build and feeds the existing component graph. Commands are
package-script names, never shell fragments.

`defineManagedApplicationRelease` is the preferred consumer boundary. One strict declaration owns
the application id, package root, entrypoint, inputs, outputs, package scripts (with `scripts.lifecycle`
optional for applications without a separate lifecycle suite), resource budget (up to 400% CPU, plus
optional per-role and per-part `resourceLimits`), state exporter, shutdown policy (with optional per-role
`stopTimeoutMs`), routes, `wireServices` with per-process `statePathsEnv` across both `pm2` and `systemd`,
and runtime placement. DevKit derives the `ReleaseProject`, component graph (including per-role selective
`componentGraph` boundaries, `universalGates`, and selective `universalProbes` / `componentProbes`),
process activation (including ephemeral PM2 `ecosystem.json` without a hand-written `ecosystem.config.cjs`,
configurable PM2 `restart`, custom `logs` whose directories are auto-merged into `stateDirectories`,
external entrypoints and `systemd` `launcherArgs`, and target-scoped `<roleId>:PORT` `environmentNames.ports`
when sibling roles share `PORT`), target, readiness probe, observation identity and immutable passport from
it. Compositional role presets (`bunApiRole` with optional `mode`, `exclusive`, and `exclusiveResource`;
`nextAppRole` defaulting to `next start` with `standalone?: boolean`, explicit `entrypoint`/`args`, and full
`runtimeStatePaths` replacement; `telegramBotRole`) and the built-in
deployment profile loader (`loadReleaseProfile`, `resolveReleaseProfilePath`, `ReleaseDeployProfileSchema` —
wired to `devkit-release --profile/--env` with canonical `releaseDeployConfig` loading and verified npm
dual-install delegation, recognized by `devkit-doctor` when `scripts/release/package.json` and
`release:prepare` accompany `release:check: "bun run release:prepare && devkit-release check"` without a
`scripts/release/runner.ts`) are exported from `stitchdevkit/release`. Database migration semantics remain
consumer-owned, so a database-enabled project must explicitly declare its migration inputs (for Prisma,
`createPrismaMigrationAdapter` from `stitchdevkit/release/adapters`). Advanced projects may continue to use
the lower-level project, graph and adapter contracts directly; the golden builder is not a compatibility
alias.

When roles declare per-role component boundaries (`inputs` and `outputs`, including `bunApiRole`,
`nextAppRole`, and `telegramBotRole`), `defineManagedApplicationRelease` builds
`project.componentCommands` strictly from those per-role components, `universalGates`, and `parts`
— omitting single-component `<appId>-check`, `<appId>-test`, `<appId>-lifecycle`, and
`<appId>-build` preset commands — and records build-time role command ownership in
`project.managedApplicationComponents` without changing the sealed runtime passport schema.
Per-role applications declare repository-wide lifecycle checks via `universalGates`.

An application with something no process runs — a static bundle its routes serve, a library its
server imports — declares it under `parts`: each part has its own `id`, `inputs`, `outputs`, its
`build` script (and optional `check` and `test`), an optional `packageRoot`, `dependencies` on
other parts or on the application, and optionally `serving` (with optional `targetId`, defaulting
to `part.id`). A part becomes a component of its own with `<part>-build`, no process and no probe,
so a change to it rebuilds it alone and restarts nothing. When `serving` is declared on a part,
`defineManagedApplicationRelease` also derives a `kind: 'static'` runtime target beside the
application's supervised process targets (under `targetId ?? part.id`), so routes and passport
sites without a port (`domain.sites[]` with `target` and no `port`) bind that static bundle while
`<runtimeRoot>/current` switches atomically after process readback. The application's own `outputs`
stay the outputs of its processes and of the passport, and in single-component mode its own build
remains `<id>-build`;
`dependencies` on the application names the parts whose change selects its component too, and its
build waits for theirs. A part named like the application or another part, a dependency on nothing
declared, an output that equals or contains another component's, a `targetId` without `serving`, a
`serving.root` outside the part's declared outputs, and a static target id colliding with a role or
another static target are refused. Adoption checks every part's scripts with the application's.

The optional top-level `releaseTransition: { stateDirectory, publicSummary? }` declares terminal
transition delivery beneath the deployment's persistent state root. The managed release carries
the validated declaration into `releaseDeployConfigOf` and `runReleaseProjectCommand`; no second
deploy configuration is needed. Absence stays absent. What an application tells its readers
about a release is the [release card](release-cards.md); reading the directory and sending the
card stay with the application and are no readiness dependency of its required work.

### Declared release probes

`project.probes` accepts additional `ReleaseProbe` definitions (such as `createJsonProbe` with
`releasePath`, `createHttpProbe` with optional `tls` and `redirect`, or `createStaticSiteProbe`
targeting a served static part) alongside the role readiness probes derived from `application.roles`.
`defineManagedApplicationRelease` appends declared probes after derived probes without overwriting
derived readiness probes (such as `<role>-readiness`), propagates every probe id into
`componentGraph.universalProbes` and `explainReleaseProject`, and binds process-scoped declared
probes onto the matching role target in `runtimeManifest.targets`. Duplicate probe ids, unknown
dependencies, cross-phase cycles, and non-HTTPS `tls` probe overrides are refused fail-closed.
Declaring any `phase: 'public'` probe marks the application as HTTP-surfaced so non-HTTP automatic
availability exemptions are not applied. During verification, a failing public probe (including a
`/health` `releasePath` mismatch against the candidate SHA or a TLS certificate hostname mismatch)
aborts verification and rolls back to the previous verified release under the project's recovery
policy.

The project half is a shorthand (`managed-application-project-defaults.ts`). What every managed
application wrote identically — report files, environment link, retention, lock wait, candidate
identity, impact, recovery, the install command, the Bun runtime adapter, the product-release unit
except its shipping paths and version strategy — is a default, and the repository and registry
paths follow from the declared runtime root (without one they must be declared, and the refusal
names the field). The declaration defaults its systemd policy, shutdown budget, schema and package
root. Nothing that depends on the machine is defaulted: host, launcher, user and group, and the
calendar's time zone stay declared. A declared field wins; objects merge one level deep. The
top-level `commands.gates` and `commands.build` are never run by a component plan, so they default
to the preset's own test and build commands instead of a second script. `runner explain` prints the
resolved project — every field with the defaults filled in — so a short declaration does not hide
what the release will do.

Every release command runs through the project's runner, which hands its statically imported
declaration to `runReleaseProjectCommand`. For an exported `managedApplicationRelease` it derives
the deploy configuration — artifacts in `.release-artifacts`, the node entry
`scripts/release/runner.ts`, direct transport — and an exported `releaseDeployConfig` is used as
written. `deploy`, `bundle`, `adopt` and `first-host` are operator commands; the rest reach the
engine as before. No module is loaded by a path computed at run time. A project therefore keeps two files: the declaration and
`runner.ts`. The runner stays because the node executes a bundle that must import the declaration
statically, and its directory is what marks a change as a change to the release control plane.

What a project does around its deploy is declared beside it, not in a deploy entry of its own:
`beforeDeploy({ args, projectRoot })` runs before `deploy` starts, with the deploy's arguments, and
throwing refuses the deploy (binaries the checkout must hold); `afterVerifiedDeploy({ result,
projectRoot })` runs once a deploy has succeeded and been verified (publishing a CLI, telling a search
engine), and its failure is the command's exit status 1 with its message while the release stands. A
step that must not fail the run catches its own error.

## Runtime modes

- `pm2` binds one exact declared PM2 target and process name. It permits adoption without a
  process-manager migration, but remains transitional and never promotes PM2 discovery into desired
  production state.
- `systemd` binds one or more declared systemd targets (`roles[]`). Normal host-app catalog, exact
  boot binding, `runtimeStatePaths` (with Linux root-to-non-root `0o751` traverse + `0o750` chowned
  state directories under `ProtectSystem=strict`), inter-role `dependsOn` (`After=<depUnit>` and
  dependency-ordered activation/recovery waves), managed `logLifecycle`
  (`DEFAULT_MANAGED_LOG_LIFECYCLE`), optional zero-downtime `systemdTargetBindingHandoff`, cgroup
  inspection and restart fencing remain authoritative. See
  [`systemd-migration.md`](./systemd-migration.md) for the migration playbook.

## Node sockets: a capability, not a path

A managed unit runs with `ProtectSystem=strict`: writable state and additional rights
are declared explicitly. Linux AF_UNIX `connect()` requires suitable DAC permissions, but a read-only
mount does not block the connection. So the filesystem policy and the authorization of access to a service are
separate boundaries. The `project-metrics` grant keeps the exact writable socket path. A capability
through which the application itself calls the controller does not exist in the suite: the application serves a service, and
the controller calls it.

The project declares a **capability**, never a path:

```ts
runtime: {
  mode: 'systemd',
  …
  nodeSockets: ['project-metrics'],
}
```

A path in the project's declaration is the project granting itself the right to write wherever it decided; exactly
such raw directives the package rejects everywhere. The name is resolved by the **node**, in its own profile:

```json
{ "schema": "host-apps-profile/v1", … , "sockets": { "project-metrics": "/run/<agent>/project-metrics.sock" } }
```

The capability vocabulary is closed and lives in the suite. Adding a member is a change of the suite, not of the project: every
member is a promise the node must be able to keep.

Resolution happens **before the release touches anything**, and refuses by name in three cases:
the machine has no node profile (`node-socket-profile-unavailable`), the profile offers no such
capability (`node-socket-capability-unavailable`), the profile names a socket that does not exist or that
is not a socket (`node-socket-absent`). The existence check does not prove a working listener.

The resolved paths enter the manifest's `operator.boot.nodeSocketPaths` as authorization evidence. AF_UNIX connect checks DAC and does not require a writable mount: the socket inode is not added to `ReadWritePaths`, so its absence at cold boot or its replacement by the producer creates no namespace refusal. The state and explicitly granted node directories keep their writable mounts. The unit bytes enter the digest and survive a rollback like the other properties of the unit. A project that
declared no capability does not read the profile at all.

### The node's answer lives on the project

What is resolved is put on the project itself (`project.nodeSocketGrants`), and this is the only source for
everyone who renders a unit. At first it travelled next to the project as a separate argument through prepare,
activation, verification and publication — eight places, and each one could fail to pass it. Two did not
pass it: the unit rendered inside the `activate` stage, and the manifest published after verification.
The lost argument looked exactly like "the node offers no such socket", so an application with
a correct declaration on a correctly configured node could not activate in any release, and all
the evidence pointed at the node profile.

Hence two rules. **There is no argument any more** — the renderer reads the field of the project it already
holds, and there is nothing to forget. **The unresolved refuses by its own name**: `node-socket-grants-unresolved`
says that the release path did not ask the node, and states directly that neither the declaration nor the profile
is at fault. Resolution is done by exactly two entries, both asynchronous and both at the boundary of an operation that touches
the runtime: `runRelease` and `verifyCurrentReleaseEvidence` — the latter works as a separate process,
so it asks the node itself.

The name `nodeSocketPaths` in the manifest differs from `nodeSockets` in the declaration on purpose: the declaration
holds capability names, the manifest the resolved paths. One name for two shapes is a map whose keys
are capabilities, handed to a reader who looks for a path; the very first such reader
finds no key and reports that the capability is unavailable.

## The application's Wire services

An application that serves its own Wire service declares it in `runtime.wireServices[]` rather than
connecting it to the node by hand:

```ts
runtime: {
  mode: 'systemd', …,
  wireServices: [{
    id: 'fixture-app.campaigns',          // a name under the namespace granted to the node
    descriptor: 'dist/wire/campaigns.json', // a revision file that belongs to one of the outputs
    endpointPath: '/v1/campaigns',
    socketEnvironment: 'FIXTURE_SOCKET',   // the application reads the socket path from the environment
  }],
}
```

A service supplied by an installed kit package is declared by the package name alone: `wireServices: [{ kit:
'example-kit' }]`. The kit declares the path, the socket variable, the service suffix and the descriptor command in its own
`package.json` (`stitchdevkit.wireService`, schema `WireKitManifestSchema`); the service is `<application id>.<suffix>`.
The kit is read from the revision's release root, the build runs its command and puts the descriptor into
`<output>/.wire/<service>.json`; every descriptor is read before the candidate is sealed. Details are in the
README `stitchdevkit/release`.

The application names neither its callers nor the socket path: the callers are granted by the `wireServices` policy of the node profile
([host-apps-operator.md](./host-apps-operator.md), the section on the service of an application or a stand), the socket lies in the unit's private
`RuntimeDirectory`. The revision's unit announces the service after the application starts and withdraws it on stop; both steps
are fenced by the unit's socket: a unit neither replaces nor withdraws someone else's binding. On
a rollback the descriptor of the previous revision is announced. The declaration refuses by name: a service twice, two
variables with the same name, a descriptor outside `outputs`, an unknown role, and, with several roles, a service without a role.

## Node directories: the same boundary

The second kind of the same request is a **directory** that the node shares between services. A local Telegram
Bot API server puts downloaded files into one directory, and the bot deletes a file after processing it. Under
PM2 the bot wrote there as it pleased; in a managed unit everything outside the state root is read-only, the deletion fails, and
the directory only grows. The declaration names a capability:

```ts
runtime: { mode: 'systemd', …, nodeDirectories: ['telegram-bot-api-files'] }
```

the node answers with a path in the profile (`"directories": { "telegram-bot-api-files": "/…" }`), the unit receives
one more `ReadWritePaths`, the manifest `operator.boot.nodeDirectoryPaths`, the project
`nodeDirectoryGrants`. The refusals are named as for sockets: `node-directory-profile-unavailable`,
`node-directory-capability-unavailable`, `node-directory-absent` (the path is not a directory or does not exist),
`node-directory-grants-unresolved`. They are resolved by the same two entries — `runRelease` and
`verifyCurrentReleaseEvidence` (`engine/node-directories.ts`).

## Boot readiness

The boot probe is a discriminated contract with two forms. Historical declarations carrying only
`url` and `timeoutMs` are read as `kind: 'http'`, so units rendered before this contract keep their
exact bytes and digest.

- `http` — the original loopback endpoint. Unchanged in behaviour and in wire form.
- `application-state` — readiness comes from the canonical application state the engine already
  owns. The probe selects nothing: no path, no port, no command. It exists because an application
  with no listener — a queue worker, a bot, a scheduled processor — otherwise had to open a port and
  serve HTTP for the supervisor alone. A port inside a declared URL is a binding smuggled into a
  repository declaration, and this project's border rule says a value you cannot fill in without
  knowing where the code runs is exactly that.

The application-state answer is bounded by the same reader that backs `apps`: a symlinked,
oversized, out-of-tree, malformed or identity-drifted state file is never readiness, so a snapshot
left by a previous release cannot satisfy the current activation. Two further conditions apply.
The snapshot must claim readiness — `ready` with a health that is not `unhealthy`, or `readiness:
'ready'` for the managed-server exporter. And after we start or restart a unit the state must be
published **after** the wait began: readiness is a claim about the process running now, and a
snapshot written before the restart proves nothing about the process that restart produced. A unit
that was already running when reconcile confirmed it is not asked for a new publication, because
demanding one would fail a healthy application for saying nothing new.

An `application-state` probe with no passport to bind it to is refused rather than passed.

Every prepared runtime manifest carries `managed-application-runtime-passport/v1`, the exact
release SHA and the SHA-256 of its declaration. The engine also materializes that passport as a
read-only identity artifact inside the immutable release and injects its fixed path only into
process activation environments. Before switching a managed systemd process, activation captures
only the bounded DevKit-owned release environment and the exact installed unit digest. Automatic
rollback uses that evidence to restore the previous immutable release without interpreting its
manifest through a newer contract; no declaration is edited in place.

The first transition from an exact pre-passport systemd release is a separate temporal boundary.
The engine may capture a missing identity environment only when the live SHA, immutable release
root, runtime state root and systemd unit all match a regular retained runtime manifest for the
same deployment identity, and that manifest does not declare Managed Application Runtime. The
target activation still requires the fixed canonical passport path. Once a retained manifest
declares Managed Application Runtime, a missing identity is never treated as legacy. Rollback may
restore the exact pre-passport environment, and a later re-adoption repeats the same bounded proof;
the engine never manufactures an identity for historical bytes.

## Shutdown budget and supervisor proof

The declaration's required `shutdown` object is the single typed source for both application
draining and systemd supervision. DevKit derives `TimeoutStopSec` as
`gracePeriodMs + forceTimeoutMs + 5000ms`; consumers cannot provide raw unit duration text or a
second conflicting timeout. The budget is the application's, so the unit of every role derives the
same boundary; a role after the first is not left at systemd's default. The existing 300-second bounds on each application phase make the
derived supervisor boundary finite and safe before any host mutation.

The exact millisecond value is rendered into the revision-bound unit, covered by its SHA-256 and
published in derived boot evidence. Reboot reconcile reads live `TimeoutStopUSec` and returns
`binding-mismatch` unless it equals that evidence. Rollback therefore restores the old immutable
unit and its own budget rather than recomputing policy from the new release. Low-level systemd
bindings without a Managed Application Runtime declaration have no shutdown budget to derive from,
so they state their boundary as `boot.stopTimeoutMs`; without it they retain the explicit
30-second default, and historical boot evidence without the field is interpreted only as that same
default.

## Application state

An application binds itself to its release with one call from the lightweight runtime-only
subpath:

```ts
import { bindReleasedApplication } from 'stitchdevkit/runtime';

const release = bindReleasedApplication(application, { onError: (error) => log(error) });
await release.start(); // before application.start(); a refusal is a startup failure
// …
await release.close(); // after shutdown; never throws, errors go to onError
```

It reads the release environment itself: outside a release `mode` is `local` and both calls do
nothing; a partial `DEVKIT_RELEASE_*` set is refused at the call. The application therefore carries
no copy of the release environment schema and no condition around the publisher — one application
that left the publisher out was restarted in a loop on its first managed release, because nothing
it published said it was alive.

The node refuses to publish for an application whose id is not the one its release declares.
`assertApplicationMatchesRelease(application, declaration)` checks the same pair against the
declaration the project passes to `defineManagedApplicationRelease`, so the application's lifecycle
test finds the mismatch on the development machine rather than on the node. The declaration is not
kept as a file in the checkout: it exists once, in `project-config.ts`.

The publisher underneath is available directly for services that own their lifecycle differently:

```ts
import { createApplicationStatePublisher } from 'stitchdevkit/runtime';

const publisher = createApplicationStatePublisher({ application });
await publisher.start();
// application start and shutdown remain consumer-owned
await publisher.close();
```

The publisher accepts no filesystem path or passport. It reads the engine-owned
`DEVKIT_RELEASE_STATE_ROOT`, `DEVKIT_RELEASE_ROOT`, `DEVKIT_RELEASE_SHA` and
`DEVKIT_RELEASE_IDENTITY_FILE`, proves that the identity is a bounded regular file at the fixed
location in the immutable release, then subscribes to the StitchKit `ApplicationHandle`. StitchKit's
latest-value sink keeps one write in flight and one replaceable newer revision. `start()` waits for
the initial atomic write. Unchanged state is republished every 30 seconds as a liveness heartbeat;
freshness readers therefore use three missed publications (90 seconds) as the silence boundary,
not the age of the last application revision. The interval is bounded and can be shortened for a
stricter deployment, never extended past 60 seconds. `close()` stops the heartbeat, unsubscribes,
writes the final current snapshot and flushes it.
Write failures remain measurable through publisher status and the optional error callback.

The engine passes the runtime `state` directory as `DEVKIT_RELEASE_STATE_ROOT`; the publisher appends
only `operations/managed-application-runtime-state.json`. The resulting canonical file is therefore
`state/operations/managed-application-runtime-state.json` below the runtime root, exactly where the
reader looks. There is no CLI or API path option. Temporary files are exclusive, bounded to 64 KiB, fsynced
and atomically renamed; symlinked identity and state targets fail closed. The reader validates
stable deployment, target and application identity together with the exact release SHA and
declaration digest. The declaration chooses one typed exporter:

- `stitchkit-application-snapshot/v1` carries the released provider-neutral `ApplicationSnapshot`
  with epoch, monotonic revision, lifecycle, health, readiness, admission and bounded resources;
- `stitchkit-managed-server/v1` keeps the original HTTP/WebSocket lifecycle projection readable.

The outer DevKit record binds either value to the immutable passport. For the neutral contract,
the outer `applicationId`, `snapshot.id`, `releaseSha` and `declarationSha256` must all match the
active passport. An exported schema that does not match the declared exporter is invalid rather
than guessed.

The state machine is deliberately non-optimistic:

```text
not declared ─┐
missing ──────┤
invalid ──────┼─→ unknown
oversized ────┤
identity drift┘

valid exact evidence → observed → application lifecycle / health / readiness
```

Runtime actual state, application state and observer incident remain separate fields in `apps`.
Missing application evidence cannot turn a running process into “application healthy”, and an
application report cannot override systemd/PM2 actual state.

## Adoption

The declaration lives only in `project-config.ts`. The engine derives its JSON and its digest
(`declarationSha256`) when it makes a release and keeps both in the immutable release; the checkout
holds no `.devkit/managed-application-runtime*.json`.

`adoptManagedApplicationRelease` is a check, and `runner.ts adopt` runs it: it proves a Bun lockfile and
the four declared package scripts and prints `managed-application-runtime-check/v1`. It writes no
file and changes no source, process, database or deployment. There is no fixed CLI and no
`.devkit/managed-application-runtime-adoption-input.json`.

## First-host readiness

`inspectManagedApplicationFirstHost` is a bounded read-only preflight over the declared host
contract. It always reports the complete six-check set: environment file, trusted bare repository,
runtime root, state root, required executables and supervisor binding. Every check is typed as
`ready`, `missing` or `conflicting` and includes exact remediation when it is not ready. Conflict
wins the aggregate result, then missing; the command never creates directories, secrets, origins or
units and accepts no caller-selected path or command.

This separates host provisioning from release bootstrap. A first immutable release may create
DevKit-owned release state, but it cannot guess an environment file, trusted origin or supervisor
authority.

## Golden consumer lifecycle

The canonical reference sequence is:

```text
derive → adopt → first-host readiness → immutable first release
       → persisted application snapshot → operator projection/restart
       → next immutable release → exact rollback
```

`pm2` is a transitional adoption adapter. `systemd` is the canonical production
authority with revision-bound units and catalog-fenced operator actions. In both modes, durable
application truth is the identity-bound file below the runtime state root. PubSub or another live
wake-up may reduce display latency, but it cannot replace that persisted snapshot or release
receipts because a disconnected observer must be able to resume from canonical evidence.
