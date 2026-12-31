---
title: Package boundaries
description: One self-contained package, separate public APIs and explicit installation boundaries.
type: architecture
status: active
created: 2026-08-09
updated: 2026-12-30 05:48 +04:00
---

# Package boundaries

## API by consumer role

| Role | Surface |
|---|---|
| One managed application | `defineManagedApplicationRelease`, ordinary graph/probe/recovery declarations |
| A multi-component release | `stitchdevkit/release`, an explicit component graph and transport |
| A running application | `stitchdevkit/runtime`, runtime context and state publisher |
| Observation without control | `stitchdevkit/release/read-only` (with `hostAppsPlatformPaths`, where a node keeps its files), `stitchdevkit/release/read-only/wire-client` |
| An adapter or probe | `stitchdevkit/release/adapters` (including `createSystemdSupervisor`), `stitchdevkit/release/probes/mcp` (and HTTP/TCP/command probes from `stitchdevkit/release`) |
| A node operator | `stitchdevkit/release/node-control` (revision publication, routes, route logging, node jobs, runtime plans and runtime owner contracts) |
| A consumer's release publication engine | `stitchdevkit/release/publication` (`conductPublication`, `commandPublicationJournal`, `ConductedPublication`, `ConductedStage`) |
| A library publishing itself | `stitchdevkit/release/library` (`LibraryReleaseDeclaration`, `libraryReleaseStages`, `runLibraryStage`, `runLibraryRelease`, `libraryDeclarationRefusal`) |
| A product an application installs | `stitchdevkit/release/installable` (`sealInstallableRelease`, `verifyInstallableRelease`, `proveProductInstaller`), `devkit installable` |
| npm Trusted Publishing & provenance verification | `stitchdevkit/release/npm` (`publishTrustedNpmPackages`, `verifyTrustedNpmPackages`, `waitForNpmVisibility`, `inspectRegistryPackage`, `assertNpmProvenanceStatement`) |
| Running a finite workload | `stitchdevkit/release/run-observation` (`runNodeWorkload`, queue and progress snapshots); the process-slot level (`admitRun`, `releaseRun`, `envelopedRunCommand`) is in `stitchdevkit/release` |
| Showing a CI run | `stitchdevkit/release/ci-run` (`CiRunSummarySchema`, `NodeCiRunSnapshotSchema`), the contract alone and safe for a browser; `readCiRun` is in `stitchdevkit/release/run-observation` |
| Log epochs | `stitchdevkit/release/epochs`, `stitchdevkit/primitives` (`parseEpochJournal`) |
| Verifying the delivery | `stitchdevkit`: `verifyInstalledRelease` (the signed record and the archive), `devkit restore` |
| Whose a directory is, and what its project looks like | `stitchdevkit/project` (`describeProject`, `readProjectPicture`), `stitchdevkit/project/browser` (the schemas of the answer) |
| Every project of a machine | `stitchdevkit/project` (`describeMachineProjects`), `devkit projects [--json]` |
| Backlog and declarations | `stitchdevkit/quality/backlog`, `stitchdevkit/quality/backlog/browser`, `stitchdevkit/quality/passport` |
| Shared-checkout batch landing | `stitchdevkit/batch-land` (`prepareBatchLandManifest`, `orderBatchWritePaths`, `resolveAffectedWorkspaces`, `acquireBatchLandLock`, `landPreparedBatch`) and `devkit land` CLI |
| Repository DEV stand declaration (`devkit.dev.ts`) | `stitchdevkit/release/dev-stand` (`defineDevStand`, `DevStandDeclarationSchema`, `DevStandRunnerRefusal`, `resolveDevStandRoleUnit`, `renderDevStandPlan`, `parseDevStandOwnership`) |
| Desktop development stack supervision | `stitchdevkit/release/desktop-dev` (`defineDesktopDevStack`, `startDesktopDevOwner`, `createDesktopDevControl`, `startViteSupervisor`, `runDesktopDevBundle`, `stageBundleBuild`, `swapAppBundle`, `awaitDesktopDevRestart`) |

The managed builder does not replace a complex graph automatically: selective outputs, database
transition, probes and recovery policy must be preserved in substance. The shared cache helper
removes the repetition of workspace paths without migrating the topology. Splitting the internal
driver/recovery code introduces no new public DSL.

### What belongs to the public surface

Public is what a consumer imports, and what the package README or the consumer template
documents as callable. The rest is an internal module of the engine: it stays available
to tests and to the node binary by relative path, but gets neither a name in the root nor a subpath.

- **The root** `stitchdevkit/release` exports only such names; the surface is read on
  one screen of `packages/sdk/release/src/index.ts`. A new export is added together with a
  consumer or a documented scenario; a name without a consumer needs a recorded
  reason (the next item), rather than staying silently.
- **The list of names is kept deliberately.** `test/public-export-lists.ts` lists the names of the roots
  `stitchdevkit` and `stitchdevkit/release` and the subpaths of the single package;
  `test/public-surface-is-a-deliberate-list.test.ts` reads the packages and refuses on any
  divergence in either direction (a name added or removed without editing the list), on `export *` in the
  root, on a name without a user and without a reason, and on a reason for a name that has a user.
  A user is a file outside the package's own `src`: the `src` of another package or a script that
  imports the package, a template, a README. A name without a user carries a one-line reason in the list.
  The detector is checked by a positive and a negative control on synthetic inputs and by an edit of
  the real root.
- **Use by consumers is measured by a script, and names without a user are not deleted.**
  `bun scripts/consumer-import-scan.ts <consumer root>...` reads the git-tracked files of
  each checkout (outside git — the tree without `node_modules`, `vendor`, `.next`, `dist`, `.devkit`) and
  prints for every specifier of the package (`stitchdevkit`, `stitchdevkit/release`, any subpath) the
  names imported from it: `import { … }`, `import type { … }`, `export { … } from …`, including
  multi-line ones; `import * as`, a dynamic `import()` and a side-effect import read the module whole
  and are printed as `*`, a default import as `default`. Only the package's own name and its
  subpaths are searched; previous identity names are not searched, and a scan with an outdated name would
  silently find zero.
  Before the summary every pair of source file and specifier with names is printed. The counter includes
  only files that were read; tracked files deleted from the working tree are listed separately.
  A damaged Git index, an unavailable root and read errors stop the scan. Falling back to a glob
  is allowed only on an explicit answer from Git that an existing directory is not a repository.
  `test/consumer-import-scan.test.ts` holds this with a positive and a negative control. A name or
  a subpath leaves the package by a separate decision with an entry in
  `packages/sdk/CONSUMER_BREAKING_CHANGES.md` and only when the scan over all checkouts of the portfolio
  does not find it; a checkout that is not on the machine (a Mac, a foreign repository) is not seen by the
  scan, and its owner learns of the loss from the entry and the update. A name a consumer has already
  lost returns to the list with the reason `RESTORED`.
- **A subpath is declared explicitly.** A wildcard over a source directory is forbidden: it publishes every
  module that will be written in that directory. There is one exception, and it is not about code:
  `stitchdevkit/quality/plugins/*` serves a closed directory of `.grit` data.
- **The invariant is checked** by `test/package-export-map.test.ts`: there is no wildcard over `.ts`,
  every `exports`/`bin` target exists on disk and is covered by `files`.
- **Tool and application dependencies are independent, except Zod.** One DevKit artifact declares
  ordinary exact `dependencies`. The graph is installed by the package manager; the SDK does not restore
  placement and peer resolution on its own. These libraries are imported with ordinary package
  imports; there are no public foreign dependency facades and no custom provider. A consumer may not
  use StitchKit or may choose another application version, and does not declare the tool's internal
  dependencies. Zod is the only library the package takes from the application
  (`peerDependencies.zod`, `^4.6.7`): the public schemas are the same Zod objects the application
  builds its own from, and two copies of the library make their declarations incompatible with each other.
  A standalone program is a separate compilation boundary: `programStitchkitImports` resolves
  all bare StitchKit imports of the graph from the program's entrypoint, including the SDK's imports, and
  the public `createNativePackaging` of the same installation ships the native loader and companion assets.
  A missing export of the selected provider refuses the build; an explicit foreign path keeps the
  native guard. The installed SDK dependency does not change in the process. A project that bundles a
  program of its own puts the same rule first in its `plugins`: `programStitchkitProvider(entrypoint)`
  from `stitchdevkit/program-stitchkit` resolves every bare StitchKit import of the bundle, the
  package's included, from the program's installation, so the bundle carries one StitchKit and its
  packaging meets one loader; `programStitchkitRefusal` names the program's version and the range the
  package supports when such a build fails. StitchKit is not a peer: outside a bundle the package's
  tools keep the exact version they were proven on, and an application keeps its own.
  The snapshot v1 protocol is written in DevKit with its own Zod schema. Operational errors inside
  DevKit keep their class identity; the native-free runtime does not load the operational engine.
  Root `overrides` or `resolutions` on an SDK dependency get a refusal before the write and in doctor
  (naming the manifest and the key). An application that imports a package from the SDK's dependencies
  without its own declaration in its installation boundary declares it itself.
- **A source import names the file.** Relative imports are written with the file's extension as it
  lies on disk (`./a.ts`): Node ESM does not guess the extension, and the build has no code of its own
  for rewriting specifiers — `tsc` with `rewriteRelativeImportExtensions` emits JS (`./a.js`) and
  declarations (`./a.ts`) in one pass. The package does not import itself by name: Release and
  Quality import the core relatively. `test/relative-imports-name-their-file.test.ts`
  refuses an extensionless, a directory and a `.js` name of a TS file in the whole repository.

One version and one artifact do not mean one eager API. Distribution, release,
quality and runtime have separate export graphs. The same package may have
several independent installations, listed by the receipt's `packageFiles[]`.

A finite command of any package goes through one runner: `runFiniteCommand` from `stitchdevkit`
(`packages/sdk/src/command.ts`), built on StitchKit `runNativeCommand`. What the caller decides about a
command is a required field of the specification, and it has no default value:
`environment` (`'ambient'` or `{ declared }`), `descendants` (`'terminate-after-leader'` or
`{ leave: '<reason>' }`), `output` (`capture` with a byte limit, or `stream`) and the deadline
(`timeoutMs` or `signal`). The runner refuses before the launch if a field is missing, so a change of a
default in the library does not change what a build, a gate or a host command does. Exceeding the
deadline or the output limit is one typed `CommandBoundError` (`code: 'timeout' | 'output-budget'`, the
cause in `cause`), an executable that cannot be started is `CommandStartError`; nobody classifies by the
message text. Death by a signal is not read as a code: `exitCode` equals `null`, and `requireExitZero`
names the signal.

`leave` is set only where a command starts a helper that must outlive it, and the reason
is written beside it: launching a detached launcher over ssh (`transports/portable-transport.ts`, the
direct release), ssh, scp and rsync whose `ControlPersist` master DevKit opens under its own control path
(`transports/target-ssh.ts`), `open` and
`xdg-open`, a workload under its own guard, a launcher under a guardian and the consumer update worker
(their helpers are taken over by a lease, not by the parent). For all other launches the process group
stops together with the leader.

A command that needs the operator's terminal itself (a repeated run of its own CLI, a consumer gate,
`bun test`, a release stage with a prompt) is set by two specification fields: `output: 'inherit'`
gives it the caller's stdin, stdout and stderr (a TTY stays a TTY, the bytes do not go through the
runner, so `stdin`, `drainTimeoutMs` and a byte limit are refused with it), and `group: 'caller'` keeps
it in the caller's group, so that Ctrl-C reaches it. Such a command has no group of its own, so
`descendants` is not named in the specification (the type and the runner refuse), a stop signals only the
leader, and `stop.target: 'group'` refuses. This is a separate branch of the `CommandSpec` type, not a
default: an ordinary command still names `descendants`. The ready call is `runTerminalCommand`
(`packages/sdk/src/terminal-command.ts`): without a deadline, the command's status as the answer
(`128 + signal` for a killed one), and a SIGTERM or SIGHUP to the caller stops the leader; SIGINT is not
intercepted, the terminal delivers it to the command itself. Quality calls `runNativeCommand` with the
same `stdio: 'inherit'` and `group: 'caller'`.

An engine stage command (`runStageCommand` in `release/src/engine/command.ts`) adds to the runner what
it does not know: the echo to the operator, the stage log, the build-resource scope, the engine's bounded
`PATH` and `preserveFailureOutput`, and calls `runFiniteCommand`; its `descendants`, `output` and deadline
are required just the same, and a stage's question (`git`, a probe) is read in `capture` mode without echo
and log. Quality's `git-query.ts`, `biome-profile-report.ts`, `test-runner.ts` use the same
qualified StitchKit with the same required command bounds; `document-stamp.ts`
starts no processes.

This is held by `test/every-finite-command-declares-descendants.test.ts`: `runNativeCommand` is called
only by the runner and these three places, every call of the runner names `descendants` as a literal (or
passes it as a typed field of the caller), or it is a terminal command (`group: 'caller'` with an
inherited `stdio` or `output`) that does not name `descendants`; `runTerminalCommand` names
`environment` at the call. `Bun.spawn`, `Bun.spawnSync` and `node:child_process` are allowed only in the
files of the table below. A file in the table without a process launch in it is red too.
An archiver whose bytes enter an integrity decision (unpacking the target updater, reading the packed
manifest and bin) is run as `/usr/bin/tar` with a fixed `PATH`, not by the ambient PATH.

### Exceptions to the single process launch

Here are the files that launch a process bypassing the runner, and the reason for each. The runner
launches a finite command that the caller waits for; a process that lives longer than the call or itself
holds a resource and output rotation is something it does not express.

| file | why not the single launch |
|---|---|
| `packages/sdk/release/src/run/project/project-runner.ts` | the supervisor of a project daemon: stdio is inherited or written with rotation |
| `packages/sdk/release/src/run/project/project-run-process.ts` | the project daemon lives longer than the call |
| `packages/sdk/release/src/desktop-dev/owner.ts` | long-lived desktop-dev stack process-group owner with pipe framing, log rotation and group drain on exit |
| `packages/sdk/release/src/desktop-dev/vite-supervisor.ts` | long-lived Vite dev-server generation supervisor that freezes/replaces its process tree on silence or broken-page verdicts |
| `packages/sdk/release/src/desktop-dev/bundle-runner-lifecycle.ts` | spawns a detached parent-exit watcher process that terminates the launched desktop app if the runner receives `SIGKILL` |
| `packages/sdk/src/run-scratch-lsof.ts` | an `exit` and signal handler cannot wait for a promise: on a platform without `/proc` it asks `lsof` synchronously, while the runner is asynchronous |
| `packages/sdk/src/this-account.ts` | the name of the account is asked where a value is built synchronously; `/usr/bin/id` is run once per process, bounded by 5 s, and starts nothing itself |
| `scripts/live-log-wire-acceptance.ts` | an acceptance script: three long-lived services (the client stream is read by the runner) |
| `scripts/packaged-runtime-owner-consumer.ts` | a long-lived service |

The shell `flock(1)` in `release/src/build/build-resource-guard.ts` inside the shell guard of a build
launch holds the build slot, not a node lock; there is no TypeScript code that takes it. Tests launch
processes themselves (`Bun.spawn` and `spawnSync` in test files) and are not part of this table: the rule
applies to the packages' `src` and to `scripts`.

**The node compiles the engine, and that bounds the imports of release.** The node's multicall binary
is built from this package and pulls in the engine whole (404 modules). So an import of quality from
release would pull the quality subsystem and its native source parser into every node binary, which
the node does not need. Both APIs live in one package, and the boundary between the release engine
and the native parser stays enforced.

Hence the only deliberate exception to the rule "one document — one parser": release reads the repository
key from `.passport.json` itself, narrowly — the file name and one field, without layout,
rules and policy. What keeps them in step is not tidiness but a gate
(`packages/sdk/release/test/a-release-names-its-repository.test.ts`): both readers read the same
bytes, and the test turns red as soon as the field moves. One narrowing is named out loud: release reads
JSON, not JSONC, and a declaration with comments gets a refusal by file name, not a different reading.
So receipt schema 5 keeps the canonical
`suiteManifest` and `packageFiles[]`: one managed dependency, in particular `stitchdevkit`, may be declared
in several package.json files without workspace scanning and path heuristics.

One owning `packages/sdk/package.json` sets the source exports and all 15 CLIs.
Release and Quality are private directories inside it; nested DevKit package manifests
do not change self-resolution. The build emits declarations relative to the owning root,
and the resource roots `release/templates`, `quality/configs`, `quality/plugins` stay separate.

Required imports from main, bin and the public code leaves have ordinary tool dependencies: at
packaging every bare import of the emitted JS and declarations is checked against `dependencies`,
`optionalDependencies` and peers, and the runtime imports are written to `lib/package-imports.json`.
MCP is shipped by the tool. Optional host tooling is declared explicitly: Biome reads
policy data and is not a runtime import; the Chromium probe uses Playwright and the
browser/shared libraries of a particular host. These requirements are not passed off as an included
browser or a ready host.

The Quality CLI keeps a thin entrypoint: `semantic-cli.ts` passes the arguments and streams,
the operations lie in `cli-*.ts`; the policy root and the metadata root are distinguished.

## The fourth boundary: the node surface

The three boundaries above are what a consumer **installs for itself**. There is a fourth, which
the node installs and which a consumer only uses: the compiled operator surface
(`apps`, `node-release-*-read`, `node-locator-read`), lying in the machine's root-owned roots and
updated independently of any consumer.

This boundary has its own identity and its own version contract, and both are files on
disk, not derived facts:

| file | owns |
|---|---|
| `node-identity/v1` | `nodeId`, the moment of assignment and the version that assigned it |
| `release-node-capabilities/v1` | what this machine can do, with a monotonic revision |
| `node-surface/v1` | the surface major and minor plus the minimum supported major |
| `node-plane-manifest/v1` | the exact installed engine, invocation/read plane, capabilities and lifecycle topic |
| `node-engine-freshness/v1` | the installed build relative to the bound signed authority without an update side effect |

`nodeId` is assigned once through read-before-write: reinstalling the surface, updating the
version and rerunning the installer do not change it, and a damaged file gives a typed
`corrupt` and a refusal, not a new assignment. The identity is never derived from the hostname or the
environment — a machine can be renamed, and the deployments it holds do not become
different because of it.

A project declares which surface it supports, and the compatibility verdict is one pure function
for the check before a release and for activation. The refusal happens **before** the runtime mutation:
an already running deployment is not touched because a new release is incompatible. While the engine is
vendored by the consumer, an undeclared surface is tolerated as unknown; on a node that owns the engine it
is rejected — the contract exists before the cut it protects.

### Read-only composition is an explicit import boundary

`stitchdevkit/release` keeps one package version but exposes seven narrow observation subpaths:

| subpath | contents |
|---|---|
| `./read-only/contracts` | pure request contract and additive compatible response reader |
| `./read-only/verification` | pure digest-first verification and historical projection for an already delivered runtime-manifest inventory |
| `./read-only/client` | transport-injected correlation, total deadline and explicit delivery cap |
| `./read-only/local` | fixed resident Unix adapter with one-frame parsing and its declared 4 MiB owner cap |
| `./read-only/surface` | what the node promises to the projects it runs: the `node-surface/v1` declaration |
| `./read-only/descriptor` | Wire descriptor projected from that contract and its stable installation path |
| `./read-only/wire-client` | typed owner client composition over the StitchWire library client |

The contracts/client bundles contain no release engine, journal, activation command, listener,
credential discovery, `stitchdevkit` or `node:net`; only the local adapter owns physical
delivery. Verification reuses the suite's canonical digest implementation but owns no transport,
filesystem or command. The installed package proves the transport entrypoints import in a project
that declares nothing but `stitchdevkit` (`release/test/portability.test.ts`). A compatible reader preserves additive envelope data while validating the required
identity and operation-specific result spine. The owner contract is also the operation catalogue
used by the installed service descriptor. A newer domain schema and a newer enum value are distinct typed
reader outcomes which retain only their validated required result facts; they are never treated as
healthy or authorized. Invalid required facts carry a bounded issue code and field path without
echoing the payload. Delivery failures likewise retain a bounded category and code for timeout,
cancel, source unavailability, byte overflow, framing, correlation and contract failures, without
including socket paths, response bytes, logs or secrets.

A delivery declares its response ceiling. The injected remote boundary defaults to its fixed
1 MiB service grant, while the local owner adapter declares 4 MiB; a smaller caller ceiling is
preserved and a larger one is rejected before dispatch instead of being silently clamped. The Unix
adapter accepts exactly one newline-terminated JSON frame. Non-whitespace bytes already following
that frame are a framing error, while a valid complete frame does not wait for EOF. Receipt and log
readers stay on their existing bounded installed commands until they have an equivalent owner
method. A remote integration injects delivery selected by operator policy; a method call cannot
provide a path, command, endpoint or fallback.


### A runner loads the command it is asked

A node starts the release runner for one line of answer (`lock-file`, `launcher-settings`), several times in one
release, and every start builds the schemas of each module it loads. So a contract lies beside other contracts and
not beside the code that carries it out, a command loads its half with `loadOnDemand`, and `package.json` says
`"sideEffects": false`: a bundler leaves out the modules of the public list a project does not use. No module of the
package may be imported for its effect alone, because such an import would be left out too.
`release/test/a-runner-starts-without-the-commands-it-was-not-asked.test.ts` names the modules a start may not hold.

A runner for Linux targets only is split into files. One that names no targets, or a Mac among them, is one file,
because the native parts of StitchKit are found beside it, and its start costs about half as much again.

## Checking a candidate before a release

`buildPackageArtifact({ packageRoot, outputRoot, provenance: 'review-tree' })`
and the standard `pack:artifact --review-tree OUTPUT` of the single package use the ordinary
native packer, keeping the dirty review tree. This mode publishes nothing.

The candidate manifest contains `provenance: review-tree`, `baseSourceSha` (only
the base HEAD), the archive's `sha256` and `reviewedTreeDigest` in the format
`packed-tar-sha256/v1`. The latter is the SHA-256 of the exact uncompressed tar tree:
the paths, modes, contents and metadata the packer included. It does not claim
that unpackable checkout files or HEAD were the verified bytes of the candidate.
`verifyReviewTreePackageArtifact` re-checks both digests.

Committed packaging still requires a clean repository and records
`sourceSha`. A candidate does not have this field and does not pass the strict committed
manifest schema. The ordinary suite, vendor and update verifiers therefore reject a
review-tree artifact; a candidate cannot be taken for a published release.

## Errors and reading the filesystem

**An own error is classified by type or `code`, not by text.** `CodedError<Code>`
(`stitchdevkit`) is the base of errors that have a code: `CommandBoundError`, `NodeUpdateRefusal`
(a node update refusal), `RunWorkloadError` (run, admission and the workload guard),
`ConsumerUpdateWorkerRefusal`. The others are marker classes without a code (`ForwardnessViolation`,
`CutoverReceiptLimitError`) or a `reason` of their own class (`InventoryRefusal` in quality).
The message text is operator prose; the lower-level cause travels in `cause` on every rethrow. What
an external caller will see is derived from the code (`nodeUpdateRefusalDetail`, `runWorkloadFailureCode`),
not from the message. This is held by `test/an-own-error-is-never-classified-by-its-message.test.ts`: it
reads the syntax tree and refuses on `.message`/a variable derived from it that is
compared, searched, matched or used as a table key, and on parsing `.stderr` outside
`packages/sdk/release/src/foreign-text/`. Exceptions are kept as a "file and reason" pair and refuse if
they no longer excuse anything (currently two smoke scripts asserting the refusal text of their own CLI
across a process boundary). The detector is checked by a positive and a negative control.

**The text of a foreign process is read by one parser per tool**, `packages/sdk/release/src/foreign-text/`:
`ssh.ts` (ssh and rsync), `pm2.ts` (`pm2 delete` of an unknown process), `gh.ts` (the HTTP status from a
`gh` error), `nginx.ts` (the files the diagnostics of `nginx -t` point at), `npm.ts` (subject vs
foreign `ETARGET` classification from `npm install`), `systemctl.ts`
(`systemctl show`: `Name=value`), `systemd-analyze.ts` (a unit parser refusal). Each has a test on the
tool's real text and on a similar-looking neighbouring text it must not accept
(`foreign-text-parsers.test.ts`). Where there is a structured answer, text is not read: a file's absence
in a commit is `git ls-tree` (`readGitFileEntry`), a unit's state is `systemctl show --property=LoadState`.

**Reading the filesystem gives three states and does not glue them together.** `ENOENT` is "no"; any other
error (`EACCES`, `EIO`, `EISDIR`, `ELOOP`, `ENOTDIR`) is "failed", not "no" and not "empty". The API is
`packages/sdk/src/fs-presence.ts`: `presenceOf` returns `absent | ok | unavailable` with a cause,
`orNullWhenAbsent`, `readTextOrNull`, `lstatOrNull`, `readdirOrEmpty`, `readDirentsOrEmpty` are the
throwing forms (no → `null` or empty, the rest flies with the original error),
`ignoreMissing(what)` is a best-effort deletion handler (silent about `ENOENT`, logs the rest
with the cause). A reader on which protection or data depends (the downgrade guard, the node registries,
the live owner's directory, content-store links, a GC intent, unreadable evidence in
cleanup) refuses or keeps, and in the state output writes "unavailable", not "empty" and not
"no". A decision that can be made only from an answer, not from a guess, is not made on
`.catch(() => null)`. Text that a schema reads is turned into a value by one `parseJsonOrNull`
(`packages/sdk/src/json-text.ts`): `null` there means "this is not JSON", not "there is nothing", and the
schema rejects it; copies of `try { JSON.parse } catch { return null }` are not created. Best-effort
remains only in places where a failure changes neither a decision nor data (cleanup, display, an answer in
the safe direction), and each says so with a comment
`// tolerates: <which failure it tolerates and why that is safe>` on the handler's line,
the line above, or above the containing statement (unreadable retention metadata keeps the generation;
an unreadable process description disables index reuse and recomputes it). This is held by
`test/a-swallowed-failure-says-what-it-tolerates.test.ts`: it reads the syntax tree of
`packages/*/src` and `scripts` and refuses on `.catch(handler)`, `.then(ok, handler)` and `catch` that
answer with a default value or with nothing, without such a comment; `scripts/release*` are not yet in
scope. The detector is checked by a positive and a negative control.

Quality is an internal module of the package; semantic checks read the filesystem with the same
`src/fs-presence.ts` wrappers as the rest of the package, including the synchronous and directory ones.
StitchKit `createManagedFileBoundary` reads one ordinary file under a bound root,
while these checks also require directory listings and `stat`. The ENOENT/unavailable contract is one:
`test/fs-presence-is-one-contract.test.ts` gives the wrappers trees with an absence, a link and
an unreadable path and requires that only ENOENT counts as absence.

## Code

The root of `packages/sdk/release/src` holds only what is named from outside the tree: a file pointed to
by `exports`, a command from `node/commands/commands.ts` (`source`), a resource a module
finds beside itself through `Bun.resolveSync('./x.js', import.meta.dir)`, and `terminal-core.ts`, the build
entry of an external package whose name the packer knows. Everything else lies in a directory by meaning,
and the directories do not overlap: `node/` is the node plane (`resident/` — the resident read service,
`route/`, `nginx/`, `logs/`, `job/`, `revision/`, `service/`, `observation/`), `runtime/` is the runtime
owner (`owner/`, `driver/`, `target/`, `operation/`, `logs/`, `wire/`), `managed-application/`, `build/`,
`artifact/`, `plan/`, `runner/`, `supervisor/`, `process/`, `system/`, `product/`, `task-result/`,
`read-only/`, `terminal/`, `changelog/`, beside the existing `engine/`, `adapters/`, `transports/`,
`contract/`, `host-apps/`, `deployment/`, `release/`. It is guarded by
`test/the-release-source-root-holds-only-entry-points.test.ts`: the same list is read from
`package.json` and from the source itself, so a new file in the root gets a name from outside or a
directory. A new file in `engine/`, `adapters/` or `probes/` changes the denominator of their layer in
`scripts/coverage-floor.ts`; so modules that have no such layer are not put into these directories
for the sake of order.

A name has one place it is imported from: the module that defines it. A file that is not pointed to
by the package's `exports` or `bin` and is not called `index.ts` does not export what it itself
imported, neither as a list nor as `export { … } from`, and does not create an alias for a second path to
the same name. The exception is own names that collide at the caller, for example a wrapper with the name
of a StitchKit function. It is guarded by `test/a-name-has-one-module-to-import-it-from.test.ts` (with a
negative control in the same file).

A contract object that must not accept extra keys is declared as `z.strictObject({...})`,
not `z.object({...}).strict()`: the form is one, and the strictness is visible in the first token.
`.strict()` after `z.object(...)` and after `z.strictObject(...)` is not written. `.strict()` on
`Base.extend({...})` stays allowed: `extend`, `omit` and `pick` clone the definition with its `catchall`,
so an extension of a strict base stays strict, and on a non-strict shared base `.strict()` is what makes
the variant strict. This is how Zod 4.6 works (`node_modules/zod/v4/classic/schemas.js`: `strictObject`
builds a `ZodObject` with `catchall: never()`, as does `.strict()`; `util.extend` clones the definition
through `mergeDefs`). A check's message is set by the `error` parameter, not `message`.

A digest, a git object name and an instant are not written inline in a contract: there is one definition,
in `packages/sdk/src/wire-primitives.ts`.

| name | what it accepts |
|---|---|
| `Sha256HexSchema`, `isSha256Hex` | exactly 64 lowercase hex characters, without a prefix and without a trailing newline |
| `GitShaSchema`, `isGitSha` | exactly 40 lowercase hex characters |
| `UtcInstantSchema` | `z.iso.datetime()`: an instant with the `Z` suffix, fractional seconds allowed |
| `OffsetInstantSchema` | `z.iso.datetime({ offset: true })`: `Z` or an offset `+hh:mm`; `+hhmm` and `+hh` are rejected |

A schema accepts a string and returns it as is: without transformation and without case folding,
because a digest is compared as text. `.optional()`, `.nullable()` and `.default()` stay at the
place of use: whether a value may be absent is decided by the contract. Distribution, Release and
Quality use one implementation of the pure wire-primitives. Internal leaf re-exports keep the
narrow graph for the browser/read-only API; they do not import the operational root barrel and do not copy
a foreign library. `test/wire-primitives-are-one-contract.test.ts` checks the shared contract on
accepted and rejected values.
`packages/sdk/test/wire-primitives.test.ts` lists the accepted and rejected strings and
checks the schemas against the previous spellings on a corpus. Families with a prefix
(`release-verified-<digest>`), with a suffix (`<sha>.json`) and a slug or semver are other rules, each
with its own definition.

Both forms are held by `test/zod-schemas-are-written-one-way.test.ts`: it reads the syntax
tree of the packages, scripts and tests and refuses on `.strict()` after `z.object` or
`z.strictObject`; in the packages' `src` and in `scripts` it also refuses on an inline regex of a digest or
a git sha and on `z.iso.datetime(...)` outside the owning definition. Tests may write the previous
spelling: some of them exist to compare against it. The detector is checked by a positive and a negative
control.


The portable passport identity (`PassportRepositoryIdentitySchema`) is in `stitchdevkit/primitives`.
Quality and the node reader use one pure module through narrow internal re-exports.
The control checks the shared schema object and the same positive/negative identity cases;
the browser import does not reach the filesystem or the operational engine. The full passport check
stays a Quality API; the node reader checks schemaVersion 1 and the identity projection,
not layout/rules/domain.
