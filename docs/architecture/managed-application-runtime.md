---
title: Managed application runtime
description: Canonical release passport, component gates and bounded application-state projection for managed StitchKit applications.
type: architecture
status: active
created: 2026-08-23
updated: 2026-12-26 13:58 +04:00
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
`nextAppRole` defaulting to `next start` with `standalone?: boolean`, explicit `entrypoint`/`args`, full
`runtimeStatePaths` replacement, `previousBuildAssets` for its static directory (section "Assets of the
previous build") and `successExitCodes: [130, 143]` (section "Shutdown budget and supervisor proof");
`telegramBotRole`) are exported from `stitchdevkit/release`. A preset names
no port: the node issues each listening role its port in `portEnvironmentName` (`PORT` by default), keeps
it across releases and refuses a conflict by name, and the role's readiness is its `healthPath` on that
issued port (a declared `port` is refused with `role-port-issued-by-node`, which says what to delete: the
port a running role is served on is kept, adopted on the first release from its passport site's `port`
or the node's route); `devkit release` loads a canonical
`releaseDeployConfig` and delegates to a verified npm dual install, and `devkit doctor` recognizes the
layout where `scripts/release/package.json` and `release:prepare` accompany
`release:check: "bun run release:prepare && devkit release check"` without a `scripts/release/runner.ts`. Database migration semantics remain
consumer-owned, so a database-enabled project must explicitly declare its migration inputs (for Prisma,
`createPrismaMigrationAdapter` from `stitchdevkit/release/adapters`). Advanced projects may continue to use
the lower-level project, graph and adapter contracts directly; the golden builder is not a compatibility
alias.

A declaration holds only what the repository knows. `defineManagedApplicationRelease`,
`defineStaticSiteRelease` and `defineReleaseProject` accept no `sshHost`, `repositoryRoot`,
`runtimeRoot` or `environmentFile`, and `productRelease` has no `registryFile`: these are facts of a
machine (`RepositoryReleaseProject` is the declared half, `ReleaseProject` the half bound to a node, and
`ReachableReleaseProject` the one the release machine reaches by an SSH alias). `devkit release explain`,
`check`, `gate --local` and `adopt` run from the repository half and read no fact of a machine; the
compiler holds them to it, because their parameters are the repository type. `explain` names the fields
the node answers under `nodeFacts`, and `explain --node` prints what the bound node answered.

Every other command is bound from its own side. On the release machine (`deploy`, `bundle`, `epoch`,
`gate`, a site's `first-host`) the binding `deployments/<id>/<env>.json` (`deployment-binding/v1`, written
by `devkit release bind <env> --node <ssh alias>`, where `<env>` is the environment the declaration
releases) names the node; the node is asked through its installed `apps deployment-facts <id>
<deployment> <env> --environmentLink <link> --json` over the release's own SSH policy, or here under
`--local`, and answers `deployment-facts-read/v1`; `explain --node` also asks it `apps
deployment-traffic <id> <deployment> <env> --json` (default `deployment-traffic-read/v1` for older
callers; `explain --node` requests opt-in `--trafficSchema deployment-traffic-read/v2` to obtain
`routeWriters`, `hasNodeRouteGrants` and `devBuild` (`null` when the node's dev-build record
cannot be read), falling back to `v1` when an older node exits 2 reporting
an unknown `--trafficSchema` option). A machine that is its own node is still bound by
an alias named explicitly; nothing defaults to SSH to itself. On the node (an application's
`first-host`, `release-run` and every engine command) the runner reads the node's
settings `apps-root` and `env-root` through the same reader that answers `apps
deployment-facts`, and hands a release command `--node-runtime-base <apps-root>`. The root is the one
the node's registry holds, else the one it issues under `apps-root`; the bare repository is
`<root>/repo.git`, the product registry `<root>/state/runtime/product-release-registry.json`, and the
environment file is the one the deployment's environment link already names, else
`<env-root>/<id>/<env>.env`. A command without a binding refuses with `deployment-binding-missing` and
prints the `bind` command. A node that sets neither uses `/srv` and
`/etc`; one whose value cannot be read refuses with `node-profile-invalid` and names the setting.

The application's own gates — `<appId>-check`, `<appId>-test` and, when `scripts.lifecycle` is
declared, `<appId>-lifecycle` — run in every component model (`managedApplicationGates`). When roles
declare per-role component boundaries (`inputs` and `outputs`, including `bunApiRole`,
`nextAppRole`, and `telegramBotRole`), each role becomes a component with its own `<roleId>-build`
(the role's `scripts.build`, else the application's, in the role's package) and its own
`<roleId>-check` / `<roleId>-test`, and the single-component `<appId>-build` is not derived. A role
that runs no gates of its own declares only its build, `scripts: { build: 'build' }`, and `explain`
shows it under `managedApplicationComponents.roles` with `gates: []`.

In per-role mode the application's gates are universal gates: every release whose plan is not
`no-op` runs each of them once, whether a role changed or only a part did. A change confined to
`ignoredPaths` or adoption paths plans `no-op` and runs no gates, as in single-component mode. A
project that hands `defineReleaseDeployConfig` a component graph of its own gets the application
gates added to that graph's `universalGates` when the graph names them nowhere; a graph that names
one on a component keeps it there.

A role gate that runs the same script in the same package as an application gate is that gate and
runs once under the application's id, so a role preset's default `check` and `test` in a
single-package application do not run twice. Its id therefore becomes the application's
(`<roleId>-check` becomes `<appId>-check`), which is what `explain`, a plan, `--exclude-gates` and
gate evidence name. The merged gate runs under the application's `resourceLimits.gates`; when the
application declares none it takes the role's, and two declared limits that differ are refused with
both values. A role gate under an application gate's id that runs anything else (a role named like
the application) is refused, as is a universal gate taking an application gate's id.

Build-time role command ownership is recorded in `project.managedApplicationComponents` without
changing the sealed runtime passport schema; the project validation requires every application gate
in `componentCommands` in either model. `defineReleaseDeployConfig` refuses a component gate or
build that the graph never reaches, naming where to add it, because `devkit release check` runs every
declared gate while a release runs only what its plan selects. It also refuses two gate ids that run
the same command (executable, arguments and directory) on the same side of the release, naming both,
because the release would do that work twice.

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

A part that only checks (a schema package, shared types read from source) declares neither `build`
nor `outputs`; the two come together or not at all. It becomes a component with its gates and no
build, and a build that depends on it does not wait for it.
The node's web server reads a served part as its own account, which the deployment's barrier does
not admit: an application with a `serving` part names that account in `project.deploymentReaders`
(for example `[{ user: 'www-data' }]`), which lets it across the runtime root and no further, and
is refused before the release without one (`deployment-readers-missing`).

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
`defineManagedApplicationRelease` appends project probes after the role probes, records them in
`explainReleaseProject` and binds process-scoped probes to their targets in `runtimeManifest.targets`.
A role can name one of its own post-activation probes as `readinessProbeId`. This replaces the
derived `<role>-readiness` release probe and keeps the unit's boot check. The application can
select probes for every release with `universalProbes`. Duplicate probe ids, unknown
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
root. Machine-specific identity stays declared (host, user and group, and the calendar's time zone).
Under `runtime.mode: 'systemd'`, `runtime.launcher` is optional: when omitted, roles default to the
Bun binary installed atomically into `<nodeStateRoot>/runtimes/bun-<version>-<sha12>/bun` from the
release's gate, so upgrading the host `bun` never changes a running release's `ExecStart` and a
rollback restores the earlier release's Bun; an explicit `runtime.launcher` or per-role `interpreter`
still takes priority. A declared field wins; objects merge one level deep. The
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

## The short declaration: `devkit.config.ts`

The shortest path, a page, a small server or one SQLite file, is [small-apps.md](small-apps.md).

A project that fits the presets declares itself in one file at the repository root, found before
every other declaration path:

```ts
import { defineApp, prisma, telegramBot } from 'stitchdevkit/app';

export default defineApp({
  id: 'anon-bot',
  branch: 'master',
  runtime: { launcher: '/usr/local/bin/bun', user: 'svc', group: 'svc' },
  budget: { memoryMb: 512, cpuPercent: 50 },
  roles: { bot: telegramBot({ apiRoot: 'https://api.telegram.org' }) },
  env: { secret: ['BOT_TOKEN', 'DATABASE_URL'] },
  migrate: prisma(),
  gates: { lifecycle: 'lint' },
  errors: ['unhandled'],
});
```

`defineApp` validates and reads nothing; roles live under `roles`, so a mistyped field is refused
rather than read as a role. Where it is loaded, `devkit release` expands it into
`defineManagedApplicationRelease`; there is no second model behind it. It derives the rest from the
repository:

- `check` and `test` are the default root scripts. `gates.lifecycle` names an additional root script.
- `build` is the script of each role's package.
- A role's inputs are its directory, the workspace packages its package depends on (`workspace:`
  versions), `package.json` and `bun.lock`.
- `staticSite()` is a role without a process: the node serves the files its build leaves. A declaration of
  such roles alone expands into `defineStaticSiteRelease`.
- `sqlite()` keeps one SQLite file in the state of the deployment, tells its path in `DATABASE_PATH`,
  copies it before a migration and applies the migrations ([small-apps.md](small-apps.md#one-sqlite-file)).
- `prisma()` adds the migrations under `<dir>/prisma`, `db:generate` before the builds and
  `db:deploy` before activation.
- A script the release needs and the package lacks is refused by name (`app-script-missing`).
- Roles of one package are one component: the package has one build, so when a package holds two
  roles none of them keeps inputs, outputs or scripts of its own, and the application is selected
  and built whole. Two roles that would run the same file are refused (`app-roles-share-entry`);
  each names its `entry`.

What the repository cannot answer is declared beside the roles, in the shape the lower level would
take, and reaches the expanded release unchanged:

| Field | Expands to |
|---|---|
| `gates.graph` | a new universal gate or settings for an existing gate, keyed by gate id |
| `gates.perRole` | both `check` and `test` when present in each role's package by default, a chosen list such as `['check']`, or `false` to omit both |
| `generate`, `install`, `preflight`, `restorePoint` | the root script as the release command; `{ script, memoryMb }` admits it under that memory |
| `content` | the content capability the release fingerprints, backs up and applies |
| `caches.prepare`, `caches.builds` | the dependency cache and the build caches; the top directory of each `statePath` is kept across releases |
| `migrate.ordering`, `migrate.inputs` | when migrations run relative to builds and which changed paths select them |
| `retainedReleases`, `lockWaitSeconds`, `candidate` | project retention, lock wait and candidate settings such as `identityFiles` |
| `releaseTarget` | the product release target when its name differs from the deployment environment |
| `summaryPolicy` | `productRelease.unit.summaryPolicy`: `'required'` or `'optional'` summary paragraph under each `CHANGELOG.md` version; a unit that names none is held to `'required'` |
| `availabilityMeasurement` | the activation measurement policy in place of the default HTTP measurement |
| `universalProbes` | probe ids selected on every plan alongside the selected components' probes |
| a role's `resourceLimits` | that role's build and gate admission, over the app's |
| a role's `unit`, `launcher`, `budget` and `logs` | service name, absolute executable, runtime memory and CPU, and log files for that process |
| a role's `runtimeStatePaths` | writable paths relative to the release root, replacing the preset's list |
| a role's `singleInstance` | `true` or `{ maxPauseMs }`, as on the lower level's roles: the role never runs beside a second instance of itself, so a `zero-downtime` release pauses its route at the node's switch and restarts it in place (`trafficSwitching.roles[].mode: 'pause'`) instead of overlapping a new generation; an `environments.<env>.roles.<id>` override may set it too |
| an HTTP role's `routes` and `tls` | named routes on the role's passport domains and their shared certificate policy |
| an HTTP role's `readiness` | the id of a post-activation probe from the role's own `probes` |
| `readiness` | the probe that judges the primary role after activation, in place of the preset's |
| `parts` | a component per workspace package no process runs, with the package's `check`, `test` and `build` (or those its `runs` names; `dependsOn` replaces the parts its package names); a role or part whose package depends on it depends on it as a component, not on its files |

`expandApp` (`stitchdevkit/app`) is the expansion itself, so a project's tests read the release the
node will run instead of a copy of it.

For example, an app named `shop` can check the release scripts once at the root and run the
root test suite after the API and database checks.

```ts
gates: {
  perRole: ['check'],
  graph: {
    'shop-check': { script: 'check:scripts' },
    'api-check': { dependsOn: ['db-check'] },
    'shop-test': { dependsOn: ['api-check', 'db-check'], reads: ['database'], memoryMb: 2048 },
    'audit-data': { script: 'audit', dependsOn: ['shop-test'], reads: ['database'] },
  },
},
```

The keys `<app>-check` and `<app>-test` can replace their root scripts. A derived role or part
gate keeps its package, script and component selection. Referencing it by id adds settings
without running it twice. A selected gate pulls in all its dependencies, so the universal
`shop-test` above also runs `api-check` and `db-check` on a change to another component.
A new id requires a `script` in the package at `dir` (default `.`).
The graph can also set `phase` to `prepare` or `validate`. Unknown dependencies, cycles and
duplicate commands are refused. With `gates.source: true`, gates that read the database
still run on the target.

An HTTP role with `routes: [{ id: 'api' }, { id: 'events', pathPrefix: '/events/' }]`
keeps both traffic keys on the same target. Each route accepts its own `logging` and
`exposure`. An explicit route needs a passport site targeting that role. The release includes
only routes placed in the selected environment.
Set `tls: { owner: 'node-issued' }` on the role to have the node issue the certificate
([small-apps.md](small-apps.md#the-address)), or `tls: { owner: 'external', certificateFile, keyFile }` when
another service manages the certificate. Without `routes`, the role id names a single route
at `/`. The role's `health` still defines its boot check and the default public sampling path
when `readiness` names an existing release probe. Choose one readiness declaration for the
primary role, either its probe id or the app's top-level probe.

The presets are `bunApi` (readiness `/health`), `nextApp` (readiness `/`), `bunWorker` (no
listener) and `telegramBot` (the polling session held by this role alone; the Bot API is named, never
assumed). None of them names a port, a unit, a user or a path; a preset given `port` is refused by
name (`role-port-issued-by-node`), with the port a running role is served on kept by adoption. `runtime` and `budget` are the two
facts the node does not answer yet: they are written once, in the lower level's shape, until the node
profile carries them. A module whose default export is a `defineApp` declaration and that also
exports a lower-level release is refused (`app-declaration-twice`). `devkit doctor` reads the file
the same way; one that does not expand is a single blocking `release-engine` row with the reason.

A role that holds an `exclusiveResource` (a bot's polling session, a lock only one process may
take) cannot run beside a second generation of itself, so a `zero-downtime` application refuses it
until the role also says `singleInstance`. The two stay separate words, as on the lower level: the
resource says what only one process may hold, `singleInstance` says how a release replaces the role.
`singleInstance` pauses only a role behind a route; a role with no route, such as a `bunWorker`, is
still refused under `zero-downtime` by the switch (`traffic-switch-role-without-route`), which
`explain` shows before any release.

```ts
api: bunApi({
  dir: 'packages/api',
  exclusiveResource: 'bot-polling:shop',
  singleInstance: { maxPauseMs: 20_000 },
}),
```

The short declaration keeps the release reports where every managed application keeps them:
`runtime/last-release-verification.json`, `runtime/last-release-attempt.json` and
`runtime/bootstrap-seed.json` under the deployment's state root, with `logs` and `runtime` always
state directories. A project that moves to it from a lower-level declaration with other report
paths moves nothing by hand. Those two reports are the latest copies: `deploy result`, failed
outcomes, rollback evidence and the closing of abandoned attempts read the per-release receipts
and per-attempt archives under `state/runtime/receipts`, `state/runtime/attempts` and
`state/runtime/invocations`, whose paths no declaration sets, and `deploy verify` and `rollback`
run a runner built from today's declaration, which writes and then reads the new paths within
one invocation. The seed marker is read only by a configured `database.seed`, which the short
declaration does not declare. The reports left at the old paths are read by nothing.

## Runtime modes

- `pm2` binds one exact declared PM2 target and process name. It permits adoption without a
  process-manager migration, but remains transitional and never promotes PM2 discovery into desired
  production state.
- `systemd` binds one or more declared systemd targets (`roles[]`). Normal host-app catalog, exact
  boot binding, `runtimeStatePaths` (the deployment is entered by root and the units' group alone: the runtime
  root, `state`, `state/runtime` and `state/runtime/releases` are `0o710` with that group, given at
  activation; the state path is `0o750` owned by the unit's account, under `ProtectSystem=strict`; see
  [`systemd-migration.md`](./systemd-migration.md)), inter-role `dependsOn` (`After=<depUnit>` and
  dependency-ordered activation/recovery waves), managed `logLifecycle`
  (`DEFAULT_MANAGED_LOG_LIFECYCLE`), cgroup
  inspection and restart fencing remain authoritative. See
  [`systemd-migration.md`](./systemd-migration.md) for the migration playbook.

A role with `schedule` (`{ schedule: { calendar, catchUp } | { everyMs }, timeoutMs, verify }`) is
not a process: the release installs it as a `oneshot` service and the timer of the same name, and
systemd runs it on the schedule, at most `timeoutMs` a run, never two runs at once
(`managed-application/managed-application-scheduled-roles.ts`). It enters the supervisor's
`schedules`, not its `processes`, and its runtime target is `lifecycle: 'scheduled'` with no probes.
The declaration refuses by name what only a running process has (`portEnvironmentName`,
`readiness`, `handshake`, `exclusive`, `dependsOn`, `environment`, `statePathsEnv`, `logs`,
`runtimeStatePaths`, `stopTimeoutMs`, `successExitCodes`, `probes`, `previousBuildAssets`), a scheduled first role (the process the passport
binds), a route to it, a role that depends on it, and `runtime.mode: 'pm2'`, which has no timer and
would run the role as a process restarted whenever it exits. A run is held to the application's
`runtime.policy` as its continuous roles are (`KillMode`, `OOMPolicy`, `MemoryHigh`,
`MemorySwapMax=0`, `TasksMax`, rendered by the same function), may write the node directories the
application declares and reaches its node sockets, each resolved against the node's grants as a
role's are, so a missing grant refuses the run's unit by the same name it refuses a role's. It writes
into the journal namespace of the application's first role, so its output is kept by the
application's log lifecycle; the release records that namespace in the target's log source
(`operator.log`), and `apps logs` asks that journal, not the host's, where only systemd's lines about
the run's start and end are. A stand role rendered with a timer reads as its timer does on the DEV
line (`scheduled` while it is armed).

## The default sandbox, and a word to give up part of it

Every unit a release writes for a revision — a role and a scheduled run alike — runs in one profile
(`supervisor/systemd-service-confinement.ts`). Three settings hold without exception, as they always
did (`NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=strict`), together with `RestrictSUIDSGID`,
`RestrictRealtime`, `LockPersonality` and `ProtectHostname`. The rest is named, and an application
gives up a part only by that name and with its reason, in its policy:

```ts
runtime: {
  mode: 'systemd',
  …
  policy: {
    …
    isolation: {
      relax: [{ setting: 'system-calls', reason: 'the image role loads a native module that calls io_uring' }],
    },
  },
}
```

| Setting | What it holds |
|---|---|
| `home` | `ProtectHome=read-only` |
| `devices` | `PrivateDevices=true`: only `null`, `zero`, `random` and the other pseudo devices |
| `kernel` | `ProtectKernelTunables`, `ProtectKernelModules`, `ProtectKernelLogs`, `ProtectControlGroups`, `ProtectClock` |
| `namespaces` | `RestrictNamespaces=true` |
| `system-calls` | `SystemCallArchitectures=native`, `SystemCallFilter=@system-service`; a refused call answers `EPERM` rather than killing the process, so a runtime that tries a newer interface falls back |
| `address-families` | `RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_NETLINK` |
| `capabilities` | an empty `CapabilityBoundingSet=` and `AmbientCapabilities=` |
| `processes` | `ProtectProc=invisible` |

`MemoryDenyWriteExecute` is not in the profile: the JavaScript engines a unit runs compile to
executable memory, and the setting kills them at their first function. A reason is one line; a
setting is relaxed once; a name outside the table is refused. An API on Bun, a worker that spawns a
child, starts a thread and resolves a name, and a Next.js server run in the whole profile as an
account without root (`unit-isolation-profile-native.test.ts`).

`apps doctor --json` reports `unitIsolation`: systemd's own score of each systemd unit on the node
(`systemd-analyze security`, 0 confined to 10 not confined), the word systemd puts on it and the
settings that lower it, the heaviest first. A unit written before the profile scores what it scores;
the field does not change the doctor's status. On this repository's test node the profile moved the
score of a minimal unit from 8.8 (`EXPOSED`) to 2.0 (`OK`).

A path the sandbox hides from the unit is refused before the unit is written. `PrivateTmp=true` gives
the unit an empty `/tmp` and `/var/tmp` of its own, so a release root, a working directory, an
executable, an environment file, a writable directory or an absolute path in the environment under
either is not the file the release wrote, and the unit would fail at `CHDIR` or `EXEC` about a file
that is on the disk. Rendering stays pure; every writer of a unit into the host's unit directory
(`/etc/systemd/system`, `/run/systemd/system`) — a release role's install, a scheduled role's
units, `devkit dev` and the node's own units — reads the unit it is about to write and refuses it
with `unit-path-hidden-by-isolation`, naming the unit, the directive, the path and what hides it
(`supervisor/unit-hidden-paths.ts`). A unit whose directives hide nothing (a DEV stand's) passes.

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

`ReadWritePaths` lifts the sandbox's read-only mount over the directory, not the directory's own mode. Before
it changes anything, release admission asks the node whether each process that declares a directory can list
it, read its files and remove them (`engine/node-directory-reach.ts`): the unit's account (`User=`, its
supplementary groups and `Group=`, from `id` and `getent`) against the directory's owner, group and mode. A
unit that runs as root passes any mode only when its isolation relaxes `capabilities`; under the default
sandbox (`CapabilityBoundingSet=`) root is judged by owner, group and others like any account, so a directory
another account keeps at `700` is closed to it. The refusal is `node-directory-unreachable`, naming the
process, the directory with its owner and mode, the account, what the sandbox holds back and what to declare
(the directory through its owner or group, or `isolation.relax: [{ setting: 'capabilities', reason }]` for
root).

`devkit check` says the same before the tag. It asks the node the deployment is bound to with
`apps deployment-directories <project> <deployment> <environment> --capabilities <list> --accounts
<user:group,...>`. The node answers facts only (`deployment-directories-read/v1`): the directory its
profile grants each capability, with owner, group and mode, and the uid and groups of each account.
The check judges them with the admission's own judgement (`release/check-node-directories.ts`), so an
unreachable directory is refused there as `node-directory-unreachable` in the admission's words, and
a node that refuses the capability (`node-directory-absent`, `node-directory-capability-unavailable`)
refuses the check. What the check cannot read is said as `→ node directories: not checked`, with the
reason: a deployment bound to no node on this machine, a node out of reach, a node whose DevKit
predates the question. It never reads as reachable.

## Boot readiness

The boot probe is a discriminated contract with three forms. Historical declarations carrying only
`url` and `timeoutMs` are read as `kind: 'http'`, so units rendered before this contract keep their
exact bytes and digest.

- `http` — the original loopback endpoint. Unchanged in behaviour and in wire form.
- `application-state` — readiness comes from the canonical application state the engine already
  owns. The probe selects nothing: no path, no port, no command. It exists because an application
  with no listener — a queue worker, a bot, a scheduled processor — otherwise had to open a port and
  serve HTTP for the supervisor alone. A port inside a declared URL is a binding smuggled into a
  repository declaration, and this project's border rule says a value you cannot fill in without
  knowing where the code runs is exactly that.
- `process` — readiness verifies that the systemd unit itself is `active` and `running` (healthy
  process liveness without an HTTP listener or a `stateExporter`). When a managed role omits both
  `role.readiness` and `runtime.probe`, derivation defaults to `application-state` only for the
  primary role of an application that declares `stateExporter`; every other non-HTTP role defaults
  to `process`.

The application-state answer is bounded by the same reader that backs `apps`: a symlinked,
oversized, out-of-tree, malformed or identity-drifted state file is never readiness, so a snapshot
left by a previous release cannot satisfy the current activation. Two further conditions apply.
The snapshot must claim readiness — `ready` with a health that is not `unhealthy`, or `readiness:
'ready'` for the managed-server exporter. And after we start or restart a unit the state must be
published **after** the wait began: readiness is a claim about the process running now, and a
snapshot written before the restart proves nothing about the process that restart produced. A unit
that was already running when reconcile confirmed it is not asked for a new publication, because
demanding one would fail a healthy application for saying nothing new.

Targets whose sealed passport declares `stateExporter` always run the strict `application-state`
evaluator with no fallback. For historical sealed manifests written before `kind: 'process'`
existed — where `boot.probe.kind` is `application-state` on a target with no declared
`stateExporter` — `apps reconcile` and `apps restart` verify systemd process liveness (`running`)
against the bound unit instead of failing on a state file nothing is declared to write. When no
bound unit is available either, readiness still fails closed (`probe-failed`).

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

How a role ends the stop it was asked for is declared with the stop: `successExitCodes` (a role's, or
`boot.successExitCodes` of a low-level binding) renders `SuccessExitStatus` into the role's unit beside
`TimeoutStopSec`. systemd counts only exit 0 and a death by the stop signal itself as success, so a
server that handles `SIGTERM`, finishes its cleanup and exits `128 + signal` would end every stop with
`Result=exit-code`, and the node's failure capture, which runs as the unit's `ExecStopPost` and records
any stop whose `SERVICE_RESULT` is not `success`, would write the stop of the old process of every
release as a `terminal-failure`. The Next.js server does exactly this (`startServer` exits 143 on
`SIGTERM` and 130 on `SIGINT`, in `next start` and a standalone `server.js` alike), so `nextAppRole`
declares `[130, 143]` unless the role declares its own list. A declared code also keeps
`Restart=on-failure` from restarting the unit; any other exit code stays a failure. A unit that
declares nothing carries no line, so its bytes and digest are unchanged
(`a-declared-stop-exit-code-is-not-a-failure-native.test.ts` proves both halves on a real systemd).

## Assets of the previous build

A page rendered by one build asks for that build's assets for as long as it stays open. Next.js names
its client chunks after their content, so a release that changes a component leaves a tab opened
before it asking `/_next/static/chunks/<hash>.js` of a process that never had the file: the new
server answers 404 and Next.js reloads the whole page, and what was typed into a form is gone. Behind
the traffic switch the two builds never answer side by side, so the old process is no help either.

A process declares the directories it answers such assets from in `previousBuildAssets`, paths
nested in its `outputs` and clear of its `runtimeStatePaths` (the declaration is refused by name
otherwise). `nextAppRole` declares `<dir>/.next/static`, or `<dir>/.next/standalone/.next/static`
for `standalone`, where the build copies the directory beside `server.js`; it leaves the default out
when the declared `outputs` do not hold it, and `previousBuildAssets: []` keeps nothing.

The release keeps them while it prepares, not while it serves. When the candidate built the output,
the files that the serving release's own build had in the directory and the new build lacks are
copied into the candidate (regular files only, never a link), after the product publication has
named the built bytes and before the candidate's output trees are hashed and its metadata written.
The previous files are read where the serving release ran the process from, which a selective
release may have bound to an older release root. Each directory that kept anything gets a manifest
beside it, `<directory>.previous-build.json` (`previous-build-assets/v1`: the release they came from,
and every file with its SHA-256 and size), inside the same output and outside what the server answers.

The lifetime is one build:

- the next release takes only the previous build's own files: the ones that build kept itself are
  in its manifest and stay behind, so a chunk is served by the build that made it and the one after,
  never by a chain;
- an output the candidate carries over from the serving release is that same build and is left as
  it is, manifest included;
- a manifest that is present and cannot be read refuses the preparation
  (`previous-build-assets-manifest-unreadable`), because reading it as absent would pass the kept
  files on as the build's own;
- a resumed preparation takes back what it kept before and keeps it again, so it holds the same
  files once.

The kept files are copies, so retention removes the previous release on its own schedule. They are
part of the release's identity on this node rather than an exception to it: the rehearsal receipt,
the activation's process bindings and verification hash the output tree with them and the manifest,
so a changed kept file changes the digest those checks compare, as any other byte of the output does.
For outputs built by the candidate, the digest a product publication records is taken before them,
so it names what the build made (a selective release that reuses an output through
`reusedOutputBindings` records the predecessor's served process-binding digest instead). A
deployment installed from a publication starts with no serving release and keeps nothing
(`assertPublishedOutputTrees` checks the published artifact strictly with `hashOutputTrees`, and
`keepPreviousBuildAssetsOfRelease` returns early when `deploymentInstall` is set).

When a release declares `productRelease`, preparation withdraws any earlier inherited files from
own built outputs (outside `deploymentInstall`), keeps previous-build assets, and calls
`hashOutputWithPreviousBuildAssets` (in `packages/sdk/release/src/engine/output-tree-digest.ts`) to
record `previousBuildAssetDigests` (`{ builtDigest, servedDigest }`) in `.release.json` for every
built output that kept files (after verifying `builtDigest` against the published output digest), as
well as for copied reused outputs whose on-disk served digest is anchored to the predecessor's
metadata. When a release declares both `productRelease` and `previousBuildAssets` yet keeps zero
files, `previousBuildAssetDigests` is written as `{}` so observation does not enter the
compatibility fallback; releases without `previousBuildAssets` or `productRelease` omit the field.
`hashOutputWithPreviousBuildAssets` reads and validates each manifest through `withAnchoredFilePath`
and `readBoundedRegularBytes` (`O_NOFOLLOW`, `O_NONBLOCK`, `singleLink: true`, regular file,
non-empty `files`, matching raw SHA-256 and byte count, non-symlinked parent chain, no overlap or
duplicates, and `from` distinct from the release itself and absent when `previousSha` is `null`)
before walking the output once in DFS `localeCompare` order, deriving `builtDigest` by omitting only
the manifest and verified regular files.

Host-app observation (`createHostAppsSnapshotReader` → `resolveProductReleaseOutputDigests` →
`withHostAppProductRelease`) keeps the `HostAppRow` wire schema unchanged. When a running process's
verified binding digest differs from every published artifact's matching `productRelease` output
digest, observation checks `previousBuildAssetDigests` from the retained `.release.json` (confined
by `assertBindingRoot`, exact canonical path match, `lstat` non-symlink checks on `releases/` and
`releases/<sha>`, and `retained.sha === binding.releaseSha`, scoped per deployment identity and
release root). This shares the trust boundary of `processActivation.bindings` without re-hashing
output trees on every poll; post-activation writes on disk are caught by release verification,
`outputsWrittenAfterActivation`, and the next activation. For retained `0.317.0`–`0.318.1` releases
lacking `previousBuildAssetDigests` (bounded compatibility window scheduled for removal in the first
release after `2027-02-01`), observation falls back to `hashOutputWithPreviousBuildAssets` over the
aggregated `previousBuildAssets` and `runtimeStatePaths` of the retained `runtimeGenerations` when
at least one regular `.previous-build.json` file exists, caching verified cacheable matches per
reader instance in a `BoundedStatFingerprintCache` keyed by path-prefixed stat fingerprints of
`.release.json` and the present manifests (confirmed unchanged after reading; one-shot CLI reads and
failing reads re-walk). Any missing, corrupt, symlinked, hardlinked, escaped, or mismatched record
fails closed so the affected row(s) report `degraded` without failing sibling deployments or the
snapshot.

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
units and accepts no caller-selected path or command. `--prepare` makes the runtime and state
directories, the bare repository, and the system accounts the units run as when the node has none.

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
