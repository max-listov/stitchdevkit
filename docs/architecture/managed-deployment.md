---
title: The single managed deployment contract
description: One declaration, verified producer artifacts and exact runtime bindings for the supported supervisors.
type: architecture
status: active
created: 2026-10-12 10:55 +07:00
updated: 2026-12-13 00:06 +04:00
---

# The single managed deployment contract

A site made of ready files, which has no process, is released by the same engine by its own
declaration: `static-site-release.md`.

The managed application declaration sets the application, the component graph, the processes, readiness
and the runtime manifest. The node sets placement, grants and resource policy. `deployProject`
determines the committed source and the plan, checks the generated evidence and passes the result
through the existing release transport. Delivery of a verified artifact is an additional input
of the same operation. No separate deploy engine is created for it.

## Sources and identities

| Fact | Authoritative source | What it does not prove |
| --- | --- | --- |
| Repository | Committed passport `repositoryId` | Project, placement or managed release |
| Project | Explicit project attribution | The only application in the repository |
| Application | The managed application declaration | A deployment on every node |
| Deployment | Deployment identity and node placement | The PID and the systemd unit name are not this identity |
| Release | The exact source SHA and the listed build-input fingerprints | Serving or acceptance |
| Artifact | Release identity, target platform/architecture/runtime and verified file digests | The producer's execution platform or a successful launch |
| Process | Independent supervisor observation and process epoch | Desired state or acceptance derived from a discovered process |

One repository may declare several applications and placements. An unmanaged process
with repository attribution gets only the repository evidence actually read
from its checkout. A missing environment, deployment, release and grants stay
unknown. Contradictions between sources are kept together with their provenance.

A prepared candidate, a serving runtime generation and an accepted runtime manifest are different
records. Publication follows a fresh verification and compares the expected previously accepted
SHA. A stale writer cannot silently replace a newer accepted generation.
The runtime-owner catalog is derived from this publication; activation and restart do not require
a second manual owner declaration. A rebuild uses the saved declaration, the release
evidence and the node bindings; a foreign supervisor binding gets a refusal, not an overwrite.

## Producer and receiver

The producer performs installation, generation, builds and artifact gates on the exact source.
Its runtime dependencies belong to the application's artifact boundary independently of the
installed DevKit package. The declared outputs must contain all the bytes needed
for the launch; delivery does not install a missing native dependency on the receiver.

The producer issues sealed gate evidence through `executeReleaseGates` with a release plan. The evidence
is the only description of what is packed: the tree the gates ran on, the plan's outputs and the digest of
their bytes at the end of the run. The artifact does not name them a second time (it has no `releaseRoot`
and `outputs`): packing takes them from the evidence, recomputes the digest before and after copying and
refuses (`artifact-gate-evidence-outputs-changed`) if the bytes changed after the gates; a run without a
plan does not certify outputs (`artifact-gate-evidence-outputs-unbound`). Artifact packing
binds the evidence to the producer tree and writes into `ranOn` the producer's actual OS, architecture
and Bun runtime. The artifact identity separately names the intended target.
A declared Darwin target does not prove that a Linux binary runs there: native
 dependencies and cross-target outputs require qualification on the target.

The receiver checks the source/input identity, the producer receipt, target compatibility and all
artifact bytes before preparing the candidate. Adoption re-checks the bytes in its own
verification snapshot before copying. Concurrent verifications own different
snapshots. Candidate preparation keeps the immutable source/layout/runtime checks,
but does not run installation, generation, an artifact gate or a build. Producer build caches
are neither restored nor written. Target database gates and migrations remain
separate operations; producer artifact gates do not replace them.

Unsupported mandatory enforcement remains a refusal. Source builds keep the
ordinary install/build limits, even if the receiver supports artifact delivery.

## Boundaries of platform capabilities

| Guarantee | Resource execution on Linux | Verified artifact delivery on Darwin |
| --- | --- | --- |
| Memory and CPU ceiling | Kernel-enforced systemd/cgroup limits when grants are present | Unavailable on Darwin; no producer build is performed on the receiver |
| Tasks/process tree ceiling | `TasksMax` and the owning cgroup | No equivalent Linux kernel guarantee |
| Build admission | Node policy and shared build slots | The producer's obligation; local feedback is not transferable enforcement |
| Scratch ceiling | Measurement of growth and cleanup, without a filesystem quota | Owned verification scratch and cleanup, without a hard filesystem quota |
| Runtime binding | Exact managed systemd unit (`createSystemdSupervisor`) or atomic static site (`createStaticSupervisor`) | Static/desktop artifact delivery only (`systemd` supervision is Linux-only) |

A requirement of a Linux resource envelope cannot be met by removing the bounds or by passing local
feedback off as node enforcement. A Darwin source build that requires these limits still gets a
refusal. The supported delivery model requires an independently qualified artifact producer and does
not promise a cross-build for any application. Actual execution on Darwin arm64 is a separate native
acceptance boundary; Linux controlled tests and cross-build output do not replace it.

What a host is able to carry it says before the write. `explain` prints beside the project
(not inside it) the `executionCapability` document (`execution-capability/v1`) and, for a
supervisor that moves routes through the node's traffic switch, `trafficSwitching`: what the next
release does with the traffic and the refusal it would meet (`docs/architecture/traffic-switch.md`,
section "Release"). `check`
ends with the same document on one line. It contains: `host` (platform, arch,
runtimeVersion), `supervisor`, whether the node has a declared build policy, `runtime` — what the
supervisor holds for a running process — and two ways of getting a release: `sourceBuild` and
`artifactDelivery`. Each way is `supported` or `refused` with the code with which the engine
would refuse later, and the reason. `sourceBuild` has `bounds` per resource, including scratch and
wall time.

A resource boundary takes three values. `enforced`: the OS resource manager holds it and
cuts the work off at the line. `watched`: the engine or the supervisor watches and acts afterwards; the
process may exceed the number between checks (a command deadline).
`unavailable`: on this host nobody holds it or observes it. An impossible boundary
is named, not marked as fulfilled.

| Host | `sourceBuild` | `artifactDelivery` | `runtime` under `systemd` |
| --- | --- | --- | --- |
| Linux with a build policy | `supported`: memory, CPU, process tree and wall time `enforced`, scratch `unavailable` | `supported` | memory, CPU and process tree `enforced` via cgroup v2 (`MemoryMax`, `CPUQuota`, `TasksMax`) |
| Linux without a build policy | a command with limits or a class is refused with the code `build-resource-limits-requires-node-policy` or `build-resource-class-requires-node-policy`; without them `supported` without boundaries except the deadline | `supported` | the same |
| Darwin | a command with limits or a class, and any command of a node with a policy, are refused with the code `build-resource-enforcement-unsupported-platform`; the platform is checked before the policy | `supported` in `local` mode for portable artifacts and launcher tools (`bash`, `shasum`, `perl`, `nohup`/`nice`); otherwise `refused` with the code `launcher-tools-missing` naming the missing ones | `systemd` supervision is Linux-only (`unavailable` on Darwin) |

The launcher that accepts an artifact is a shell script, and the host is judged by its tools, not by the
OS name. It needs bash, `sha256sum` or `shasum`, `flock` or `perl`, `systemd-run` or `nohup` with
`nice`. On Linux the GNU utilities work, as always; without them the launcher checks bytes with
`shasum -a 256`, takes the lock through `perl` on an already open descriptor (the lock belongs to the file
description, so the helper may exit while the lock stays with the shell) and starts housekeeping as a
background process with `nice 19`. A detached launch (`--detach`) hands the release to a service manager:
on Linux `systemd-run`, on macOS
launchd (a one-off job `com.stitchdevkit.release.<invocation>` in the `system` domain for root, `gui/<uid>`
with a console session, otherwise `user/<uid>`; the job removes its plist and unloads itself when the
guardian has returned). A host without either refuses with the code `release-detach-unsupported` before
accepting the invocation. The scripts the
transport executes on the node over ssh (`rollback`, repair, serving-runner, launcher observation, cancel,
status, the current release) carry the same portable userland block as the launcher: one copy, without
`sha256sum`, `flock` and `readlink -f` (`perl` realpath instead of it).

The capability document names this too: `detachedDelivery` (`refused` with the code
`release-detach-unsupported` if there is no service manager), `reusedOutputCopy` (`refused` with the code
`reused-output-copy-unsupported-platform` outside Linux — the copy of a reused output is bound to
`/proc/self/fd`) and `boundaries` — what is weaker on this host than on Linux but does not refuse: on Darwin
`durable-write-reaches-drive-cache` (`fsync` without `F_FULLFSYNC`) and `route-log-writer-unresolved`.
A runtime root that passes through a symlink is refused before the first write with the code
`runtime-root-not-canonical` with the path to declare: on macOS a root under `/tmp` is declared as
`/private/tmp/...`. An artifact whose paths differ only in case is refused on a case-insensitive
filesystem with the code `case-colliding-paths`; this is decided by a filesystem probe, not by the OS name.

`check` reports and does not refuse: it runs on a machine that need not be the one where
deploy is executed. `deployProject` asks the same before the first write in `local` mode,
the only one executed on this machine, and refuses with the code of the selected way:
an artifact — `artifactDelivery`, the rest — `sourceBuild`. The `direct` mode puts the launcher over
ssh onto the node's host, the other transports execute on their own node: the dispatcher's platform
says nothing about their host, so they ask on their side. The receiver still executes
gates that read the database, and their bounds take part in the delivery decision: a node without a build
policy refuses such a gate with limits before `migrate`, not after the database has changed.

## How DevKit enters a host over ssh

Every `ssh`, `scp` and `rsync --rsh` DevKit starts — to the release target (the node alias of the deployment binding), to the
node an epoch command asks, to the signed store a node updates from, to the node a development build is
delivered to (`scripts/dev-delivery`) — takes its options from one builder,
`transports/target-ssh.ts`. The executable is still the caller's (`TransportExecutables` is where a test
puts its stand-in); the options follow it and come before `--` and the host, so a command line value
wins over whatever the machine's `~/.ssh/config` says for that host: ssh keeps the first value it obtains,
and the command line is read first.

- Forwarding is refused on every call: `ForwardAgent=no`, `ForwardX11=no`, `ClearAllForwardings=yes`,
  `GSSAPIDelegateCredentials=no` and `Tunnel=no` (`ClearAllForwardings` removes `LocalForward`,
  `RemoteForward` and `DynamicForward`; the agent, X11, delegated Kerberos credentials and the tun device
  have options of their own). A target may belong to somebody else, and an agent forwarded to it lets root
  there use every key the agent holds, on every machine those keys open, for as long as the session lasts.
- DevKit multiplexes on its own masters only: `ControlMaster=auto`, `ControlPersist=120` and a
  `ControlPath` in `/tmp/stitchdevkit-<uid>/ssh` (created `0700`; a link or another account's directory
  is refused). A client that joins an existing master gets that master's session, so a master an
  operator opened with agent forwarding hands the agent to a call that says `ForwardAgent=no` (proved on
  a loopback sshd by `a-release-target-gets-no-forwarded-agent.test.ts`), and a master opened with the
  operator's agent would let a release that is meant to use its own key ride on that authentication.
  The directory is under `/tmp`, not the platform's temporary directory, because a unix socket path is
  limited to about a hundred bytes. The repeated calls of one release reuse DevKit's master, which closes
  itself two minutes after its last session; `scp` gives its own ssh `-oControlMaster=no` first, so it
  joins that master and never opens one.
- Every DevKit master authenticates on its own: no operator master stands in for it any more. An agent
  must be connected when DevKit opens one, and a passphrase or a security key's touch is asked then. A
  headless call (`BatchMode=yes`: an epoch command, a node update, a development delivery) cannot ask at
  all and fails where it used to ride on a master the operator had opened.
- `sshAgent: 'none'` in the release declaration adds `IdentityAgent=none`: no agent authenticates
  DevKit to the target, so a release does not depend on whoever has an agent connected to the machine.
  The machine's `Host` entry for the target must then name the key, with `IdentityFile` and
  `IdentitiesOnly yes`; without them ssh offers the account's default `~/.ssh/id_*` instead, and the
  release enters with whichever of those the target accepts. The key's path is a fact of the machine and
  stays in its `Host` entry; the declaration holds only the policy. Absent, an agent may still
  authenticate DevKit. A master opened with an agent is never shared with a call that refuses one: the
  policy is part of the socket's name (`a-declared-agent-policy-reaches-the-ssh-a-release-starts.test.ts`
  follows the field from a parsed declaration to the argv of a transport).
- A hop the `Host` entry names (`ProxyJump`, `ProxyCommand`) is a second ssh OpenSSH starts with that
  hop's own `Host` options, not DevKit's. It opens no session, so nothing is forwarded to it; but whether
  it authenticates with an agent, and whether it joins an operator's master to the hop, is that entry's
  decision: a target with `sshAgent: 'none'` behind a hop gives the hop its own `IdentityFile` and
  `IdentityAgent none`.

`devkit doctor --release-hosts [--json]` asks every host the deployments of this machine are bound to whether
it opens without an agent, and names the projects of each. A host that opens only while an agent answers
(`agent-only`) is one nobody can release to once the computer that holds the agent is off: until then such a
release works, and nothing else shows the dependence. The command exits 1 for such a host and for one that
does not open at all (`unreachable`). It opens connections of its own and joins no open master, and runs `true`
on the host. A hop in the `Host` entry is entered by the hop's own options, so an agent used there is not seen.

A step on the target that itself relied on the forwarded agent (a `git pull` over ssh on the server, run
by a consumer's own script) no longer has one; such a host needs a key of its own for that step.
`test/a-release-target-is-entered-only-through-one-ssh-builder.test.ts` reads the package sources and
the repository's scripts and refuses, outside the builder, the shapes that start ssh, scp or sftp by
hand: an executable or argv element that names one of them or the ssh host, shell text that runs one in
an argv, the first argument of `spawn`/`exec*`/`execFile*`/`fork`, a name bound to such a value in the
same file, rsync's `--rsh`, `-e` and `RSYNC_RSH`, and git's `GIT_SSH`, `GIT_SSH_COMMAND` and
`core.sshCommand`. A value that arrives through a parameter or from another module is judged where it is
written, not where it is used.

## Roles

An application of several processes declares `roles[]`: a role has its own `entrypoint`, port name
(`portEnvironmentName`), readiness, resource budget, and systemd `unit`. An empty list means one role
described by the application's own fields. The application's component graph owns the processes of
every role, and each role's readiness is a separate probe of the graph: a release of one revision
checks all roles. Under systemd each unit stops within the application's `shutdown` budget
(`TimeoutStopSec`, the section about the shutdown budget in `managed-application-runtime.md`). The
launcher's arguments are shared by default (`runtime.args`), and a role that needs its own (for
example a web front end) declares `args`.

## Singleton and recovery

An application that consumes one exclusive external resource (a bot's polling session, a
single-writer lock) declares `exclusive: { resource }` on the application or on the role that owns
it (or `polls: 'telegram'` / `telegramBot(...)` in `defineApp`). `resource` names what two
generations must not hold at once. Systemd manages signal exit and stop timeouts natively via the
unit's `TimeoutStopSec=` and `KillMode=control-group`.

The project refuses a declaration that cannot be proven: overlapping `zero-downtime` for an
exclusive resource (unless the role declares `singleInstance`, which pauses incoming HTTP requests in
the node's `devkit-switch` rather than booting a standby instance), or a second holder of the same
resource. An application of several roles declares the resource on the role that owns it, not on the
application.

For exclusive roles without `singleInstance`, execution is a disruptive sequential activation:
systemd stops the predecessor unit (and waits for its cgroup to drain within `TimeoutStopSec`) before
starting the successor unit. For dual-slot HTTP roles behind `devkit-switch`, `createSystemdSupervisor`
wires overlapping standby handoff automatically; for single-instance HTTP roles (`singleInstance: true`
or `{ maxPauseMs }`), `devkit-switch` holds incoming requests under a bounded pause while the unit
restarts in place and lifts the pause on rollback ([`traffic-switch.md`](./traffic-switch.md)).

Subsequent releases keep immutable runtime generations. Failed readiness restores the proven prior
generation when the recovery policy allows it. A rollback incompatible with data migrations remains a
typed manual-recovery refusal. Unavailable recovery observation stays unknown and does not count as
success.

## The recipe through the ordinary API

This is the only description of the recipe. The package README and the consumer template refer here, and
`release/test/the-managed-deployment-recipe-runs-as-written.test.ts` executes the
commands of this section as processes on a fixture project with a staged systemd node.
A command that disappears from here or from the runner turns this test red.

The project keeps two things: a statically imported declaration (`scripts/release/declaration.ts`,
`defineManagedApplicationRelease`) and a runner (`scripts/release/runner.ts`) that passes it
and the arguments to `runReleaseProjectCommand` from `stitchdevkit/release`. The release tooling lives in
`scripts/release` with its own `package.json` and `bun.lock`, and the DevKit archive lies in
`.devkit/archives` outside git. The candidate identity by default is `bun.lock` and `.devkit/gate.json`; a
project whose release tooling is a package of its own names that package's lock too
(`candidate.identityFiles: ['bun.lock', 'scripts/release/bun.lock', ...]`). The node executes the runner
bundled with the DevKit that lock installs, so a build refuses a runner whose DevKit installation's lock
the identity leaves out, before anything is built (`release-runner-lock-unbound`, naming the lock to add).
That lock is the nearest `bun.lock` from the installation up to the project root: a Bun workspace
installs a member's own `node_modules` from the workspace's one lock, so that lock is the one named.
A project without these files declares its own `candidate.identityFiles`. A project that keeps only its
declaration follows the second recipe below. The
files the node reads from the release tree — the identity files and the runtime adapter's manifest with
its lockfile (`releaseTreeRequirements`) — are asked of the commit before the release: `release:check`
refuses with `release-tree-file-missing` with the names of files that are neither in the commit nor in the
working tree, and of files Git ignores (no commit will take them; the advice is `git add -f`), and a file
that exists only in the working tree is named as a warning for the commit; after delivery the node
refuses with the same code, not with a bare `ENOENT`.

Before the first command:

- The root `package.json` has the scripts from the declaration (`check`, `test`, lifecycle, `build`) and
  `install:boundaries`, which installs the release tooling (`cd scripts/release && bun install
  --frozen-lockfile`).
- The passport (`.passport.json`) declares the ports and routes or the reason there are none
  (`domain.placement.{ports,routes}.notApplicable`).
- `entrypoint` is an executable program: the supervisor starts it as is, without an interpreter.
- The settings of the node place the deployment ([node-settings.md](./node-settings.md)): its root is
  `<apps-root>/<project>-<deployment>-<environment>`, and its environment file is the one the root's
  environment link already names, else `<env-root>/<project>/<environment>.env`. A node that sets neither
  uses `/srv` and `/etc`. The declaration names none of these: `explain --node`
  prints what the node answers.
- The node has that environment file, a state root `<root>/state`, a bare repository
  `<root>/repo.git` with the project's branch, `git >= 2.36.0` (required for
  `git worktree list --porcelain -z`), an initialized product release registry when
  `productRelease` is declared, and
  a build resource policy (the setting `build-resources`): the build of a managed
  application declares resource limits, and a node without a policy refuses before prepare.
  `first-host`, `explain` and `apps doctor` check the `git` version before release
  (`git-version-unsupported`), and `first-host --prepare` provisions the runtime/state roots,
  bare repository and empty product release registry in one idempotent step.

On a Mac — the same commands, with what Darwin supports (verified by a run on Darwin arm64 2026-10-13):

- The project declares `buildMode: 'portable-artifact'`: a source build on Darwin is refused
  (`build-resource-enforcement-unsupported-platform`), and an artifact without a portable build with the
  code `artifact-channel-requires-portable-build`. The release is `deploy --local` with an artifact built by
  `bundle` on the same Mac.
- The profile and the settings of the node lie in `~/.config/stitchdevkit`, and a Mac that produces builds does
  not set `build-resources`: there is nobody there to execute a build policy,
  and gates with it refuse.
- The runtime root is declared without a symlink in the path: `/private/tmp/...`, not `/tmp/...`
  (`runtime-root-not-canonical`).

1. Look at the resolved declaration and this node's `executionCapability`.

   ```bash
   bun scripts/release/runner.ts explain
   ```

2. Check the committed source, the generated evidence and the packing of the runner.

   ```bash
   bun scripts/release/runner.ts check
   ```

3. Bind the environment to the node this machine reaches it by, once per release machine. The alias is
   the one SSH answers to; a release machine that is also the node names the alias it reaches itself by.
   Every command after this one asks that node for its facts through its installed `apps`.

   ```bash
   bun scripts/release/runner.ts bind production --node <ssh-alias>
   ```

4. Check the runner bundle.

   ```bash
   bun scripts/release/runner.ts bundle
   ```

5. Check the application's SDK adoption. The command reads the installed package and the declaration, and
   writes nothing. The dependencies and all declared `candidate.identityFiles` must be
   committed before deploy: it releases only a clean committed tree.

   ```bash
   bun scripts/release/runner.ts adopt
   ```

6. Check the node's readiness.

   ```bash
   bun scripts/release/runner.ts first-host
   ```

7. Release the committed revision. A repeat on the same revision is a no-op; a new revision
   is activated after the previous one's verification, and a failed verification before database changes
   returns the previous release.

   ```bash
   bun scripts/release/runner.ts deploy
   ```

8. Finish an activated release if the final verification was interrupted.

   ```bash
   bun scripts/release/runner.ts deploy verify
   ```

9. Return a retained release by its SHA; its own runner and configuration are used.

   ```bash
   bun scripts/release/runner.ts deploy --rollback <retained-sha>
   ```

10. Look at what runs now: the release, the process, the PID, the uptime and the incident — with one
    call on the node.

    ```bash
    apps status <application-id>
    ```

Check the typed terminal result and the accepted manifest: a health response of an old mutable
checkout does not prove delivery of the new release.

### Artifact delivery

A project whose bytes are built on the machine that releases declares this in the declaration:

```ts
buildMode: 'portable-artifact',
buildSite: 'producer',
```

Then the ordinary `bun scripts/release/runner.ts deploy` itself walks the producer's whole path:
`git clone --shared` of the exact SHA into a build directory (not the working tree), Git LFS objects
are taken from the repository's storage on the same disk, installation from the lockfile, `generate`,
the build in the plan's waves with the same bounds and declared-only environment as on the node, then the
gates on the built outputs. A checkout where an LFS pointer lies instead of a file is refused before the
installation: `release-candidate-holds-lfs-pointers` names the files. The node receives the bytes and does
not install, build or run gates: the gate receipt travels together with the artifact. The artifact's target
is the producer's machine (`platform`, `arch`, `bun-<version>`), and for a project without processes `any`:
the files the node serves are the same on any machine.

A deployment's build directory on a machine is the same from release to release:
`<tmp>/stitchdevkit-<uid>/devkit-producer-build-<project>-<deployment>-<environment>` (for a project without
observation `devkit-producer-build-<project>`); it is created anew for each release and deleted after it.
A generator that embeds the source's absolute path into its result (Astro hashes a component's path into an
island's `uid`) gives the same bytes from the same inputs, and a repeat without changes ships no pages. A
second release of the same deployment while the first is building is refused with `run-scratch-busy`; the
directory of a failed release is removed by the cleanup.

The release directory on the node, the launcher files and the artifact description travel over one ssh
connection in one tar stream (`node staging`): `scp` paid several network round trips for every file and a
connection for every call. The direct release transport prints where its time went:
`→ transport <total>: node staging … · artifact question …
· artifact stream … · release control … · launch … · node release …`;
the same steps are `step.finished` events (`transport/<step>`) of the progress stream. `node release` is the
release on the node up to the verdict, the rest is delivery.

`buildSite: 'producer'` is accepted only with `portable-artifact` and without `buildData` (snapshot data
is supplied by the node, and a build on the producer does not see it), and only for a `direct`/`local`
deploy of a clean commit. A caller that builds the bytes itself still passes them as the
last argument: `deployProject(config, request, executables, observer, artifact)`;
then there is no build on the producer.

Declared `outputs` carry only built runtime outputs and must never include a full `node_modules` tree.
Portable artifact entry counts are checked against `PORTABLE_ARTIFACT_MAX_FILES` (100,000 entries) before
hashing: oversized outputs are refused as `portable-artifact-too-many-files` with the entry count, limit
and largest outputs by count. Relative symlinks whose targets stay strictly within the declared outputs
(such as Next standalone trees produced under Bun's isolated linker) are preserved as symlinks, covered by
`contentDigest`, carried in the delivery stream and recreated on adoption; absolute symlinks or symlinks
resolving outside the declared outputs are refused as `symlink-in-artifact` with guidance to narrow outputs
or switch to `buildMode: 'build-in-place'`. Applications that depend on an unbundled workspace `node_modules`
tree or external symlinks use `buildMode: 'build-in-place'`. Any canonical JSON limit error during release
stages is wrapped as `release-canonical-json-limit` naming the serialized subject and stage.

Delivery sends only what the node does not have. First the artifact description and the gate
receipt travel; the runner on the node compares each file of the description with the release
`current` points to, by length and sha256 (`artifact-held`), and answers with a list of what it already
has. The node answers the same question with a refusal if it has already sealed the release of this commit
under another plan (`candidate-composition-mismatch`, the answer carries `refusal`): the release stops
before the first byte, not after the receiver has got the whole artifact.
The rest goes in one tar stream over one ssh connection, and the release prints how many
files and megabytes travelled and from which release the rest was taken. The stream carries only the bytes
and modes the description names: the producer's bsdtar (macOS) gets `--no-xattrs --no-mac-metadata
--no-acls --no-fflags`, otherwise it writes the files' extended attributes (`com.apple.provenance`) into
pax headers, and the node's GNU tar prints a warning for every file. The receiver checks every
file of the release against the description — both the delivered ones and those taken from the previous
release; a file that changed between the question and the release refuses with `held-file-changed`. In a
release that starts nothing, a taken file is a hard link to the same inode: two retained releases with shared
media take the space of one set, and deleting the old release leaves the new one whole. Beside
a process every file is copied: a program may write where it was started. The space check
before the release counts exactly what will be written: the sizes from the description minus the files
the release takes from the previous one.

The result of artifact delivery is finished and restored by the same steps 7–9.

Development explicitly uses mutable source. Preview uses the existing isolated
bindings/data, TTL and lifecycle cleanup. These profiles do not substitute the immutable production
identity with proofs of mutable source. Consumer adoption deletes nothing at the consumer:
its shell deploys and owner declarations stay its files, and a script that ran a removed DevKit file
is named by doctor with a command for deletion (`consumer-adoption.md`); immutable evidence is kept. Native
Mac qualification uses owned fixtures without live credentials.

## The canonical declaration (`devkit.config.ts` and `devkit release`)

The canonical layout keeps a single declaration at the repository root — `devkit.config.ts` using
`defineApp` from `stitchdevkit/app` — with no runner file, no separate release package, and no second
lockfile:

```ts
import { bunApi, defineApp, nextApp, prisma } from 'stitchdevkit/app';

export default defineApp({
  id: 'example-shop',
  roles: {
    api: bunApi({ dir: 'apps/api' }),
    web: nextApp({ dir: 'apps/web' }),
  },
  migrate: prisma({ dir: 'packages/db' }),
  gates: { lifecycle: 'lint' },
});
```

By default, `defineApp` derives gates and builds from `package.json`, readiness from the role
presets, ports and host roots from the node profile, and HTTP routes and availability targets
from `.passport.json`. The [short declaration](managed-application-runtime.md) can order or
customize those gates, reuse a role probe for readiness, name several routes on one role and
provide an explicit `availabilityMeasurement`. Local DEV stands use `roles` and their optional
`dev` overrides. Lower-level declarations (`scripts/release/declaration.ts` or
`scripts/release/project-config.ts` exporting `managedApplicationRelease`, `staticSiteRelease`, or a
canonical `releaseDeployConfig`) continue to work through the same `devkit release` entrypoint.
`resolveReleaseProjectModule` checks `package.json` `stitchdevkit.releaseModule` first, then
`devkit.config.ts`, `scripts/release/project-config.ts`, `scripts/release/declaration.ts`,
`scripts/releases/project-config.ts`, and `scripts/releases/declaration.ts`.

The `devkit release` program generates the runner — the same call of `runReleaseProjectCommand` with
the declaration — at the canonical path `scripts/release/runner.ts` in memory. It is bundled from
there, so the artifact, the release control plane (`scripts/release/**`), and the runner the node
executes match a handwritten runner; the commit comparison before a deploy judges the declaration and
what it imports, and a hosted gate attests the bytes of the generated runner, not of `devkit release`.
`release-tree-file-missing`, the candidate identity, and the release steps are those of the recipe
above. To target another environment on a `devkit.config.ts` project without maintaining a second
runner file, pass `-e <environment>` (for example `devkit release deploy -e stage`; default
`production`).

Before the first command:

- **Single-boundary install (`declaration` layout):** the root `package.json` pins an exact
  `stitchdevkit` version, `bun.lock` at the root is the only lock, `install:boundaries` is
  `bun install --frozen-lockfile`, `release:check` is `devkit release check`, and
  `candidate.identityFiles` names `bun.lock`.
- **Dual-install (`prepared-declaration` layout):** a monorepo that installs `stitchdevkit` at both
  the repository root and beside its release declaration (for example `scripts/release/package.json`
  and `scripts/release/bun.lock`) pins the exact same npm version in every boundary and sets
  `release:check` to `bun run release:prepare && devkit release check`. `verifyInstalledNpmRelease`
  verifies all installed paths (`installedPaths`), and when root `devkit release` is invoked while
  the declaration imports `stitchdevkit` from its verified sibling installation inside the repository
  root, `tryDelegateDualInstalledDevkitRelease` transparently delegates execution to that
  installation's `devkit release` (guarded against loops by `DEVKIT_RELEASE_DELEGATED=1`). Any
  version skew, unverified or orphan `node_modules`, or symlink escape fails closed with
  `release-runner-devkit-mismatch`.
- **Migrating away from `scripts/release/runner.ts`:** `devkit release` refuses a competing
  `runner.ts` beside the declaration (`release-runner-file-present`) so two entrypoints cannot
  diverge. `devkit consumer-update` automatically retires boilerplate `scripts/release/runner.ts`
  wrappers and rewrites matching root `package.json` scripts to `devkit release`
  (`retire-boilerplate-release-runner`), while preserving custom runners with a warning;
  `devkit doctor` emits a non-blocking advisory warning (`declaration-layout-migration`) with a
  tailored `devkit.config.ts` starter whenever legacy `scripts/release/` files remain. A declaration
  without `runner.ts` that exports `releaseDeployConfig` is accepted when `runnerEntrypoint` names
  the canonical `runner.ts` path beside the declaration (`isCanonicalGeneratedReleaseDeployConfig`);
  any non-canonical `runnerEntrypoint` refuses with `release-runner-deploy-config-exported`.
- A rollback across the move from a legacy runner file runs the retained release's own runner.

`check` and `gate` take the node's run place themselves: run outside one, `devkit release` runs itself
again inside the place, and its exit code is the check's.

1. Look at the resolved declaration and this node's `executionCapability`.

   ```bash
   bun devkit release explain
   ```

2. Check the committed source, the generated evidence and the packing of the generated runner.

   ```bash
   bun devkit release check
   ```

3. Release the committed revision.

   ```bash
   bun devkit release deploy
   ```

4. Return a retained release by its SHA, including one released with a runner file.

   ```bash
   bun devkit release deploy --rollback <retained-sha>
   ```

The other commands of the runner (`bundle`, `adopt`, `first-host`, `deploy verify`, `epoch`) are the same
words after `devkit release`. `release/test/a-declaration-alone-releases-through-devkit-release.test.ts` exercises this layout through `devkit release`.

## Several environments of one application on one node

One application can run on one node in several environments at once (for example, `production` and `stage`) without duplicating the repository or bypassing the engine by hand. Each environment gets its own runner and its own deployment identity, and everything that could collide on disk or in the supervisor is separated automatically.

### One runner per environment

The main environment `primary`/`production` uses `scripts/release/runner.ts` without the `runner` parameter. Each additional environment keeps its own thin runner beside it (for example, `scripts/release/stage-runner.ts`), which passes its path relative to the project root to `runReleaseProjectCommand`:

```ts
import { runReleaseProjectCommand } from 'stitchdevkit/release';
import { stageRelease } from './stage-declaration';

await runReleaseProjectCommand({
  declaration: { managedApplicationRelease: stageRelease },
  projectRoot,
  args: Bun.argv.slice(2),
  runner: 'scripts/release/stage-runner.ts',
});
```

All commands (`explain`, `check`, `bundle`, `adopt`, `first-host`, `deploy`, `deploy --rollback <sha>`, `epoch`) work the same for each runner, and `--help` and the CLI error messages print the name of exactly this runner.

### What each environment declares separately

- **The deployment identity**: its own `observation: { deploymentId, environment }` (for example, `{ deploymentId: 'primary', environment: 'production' }` and `{ deploymentId: 'primary', environment: 'stage' }`).
- **Roots and secrets on the node**: the node places each environment apart by its profile — its own root `<appsRoot>/<project>-<deployment>-<environment>` with `state` and `repo.git` under it, and its own environment file `<envRoot>/<project>/<environment>.env` — and the release machine binds each environment once (`bind <environment> --node <ssh-alias>`).
- **Systemd**: separate `unit` names for each environment and each role (derived automatically from `id`, environment, and role in `defineApp`).
- **The passport (`.passport.json`)**: separate entries in `domain.sites[]` for each `environment` with their own domains and ports. A port reservation with `exclusive: true` is incompatible with two deployments of one project on one node (`exclusive-conflict`): for co-location on one host, `exclusive` is not enabled on the port reservation profile.

### What is isolated automatically

- **The artifact directory (`artifactRoot`)**: for `scripts/release/runner.ts` `.release-artifacts` is kept, and for each additional runner its own directory `.release-artifacts/deployments/<slug>-<hash>` is derived inside the ignored `.release-artifacts` (if needed, the path can be overridden with the `artifactRoot` parameter). Cleaning the root `.release-artifacts` when the main runner builds does not delete the `deployments/` subdirectory.
- **Wire Kit `projectId` and systemd unit prefixes**: for `primary`/`production` the prefix stays equal to `<applicationId>` (`<applicationId>-<role>` with several roles). For other environments with `deploymentId === 'primary'` `<applicationId>-<environment>` is derived (when it exceeds 63 characters, a truncated prefix with an 8-character hash), and for non-`primary` deployments `<applicationId>-<deploymentId>-<environment>-<hash>` (within 63 characters), so different `(deploymentId, environment)` pairs do not overlap. Internal `role.id` and route target IDs do not change. Projects on `devkit.config.ts` select environments with `-e <environment>` on `devkit release` instead of maintaining a second runner file.
- **Locks, `current`, retained releases and the `host-apps` catalog**: each environment keeps its own `current`, retained releases and state in its `runtimeRoot`, and the catalog records and locks are separated by `(projectId, deploymentId, environment)`. A rollback of one environment (`bun scripts/release/stage-runner.ts deploy --rollback <sha>`) does not touch the processes, `current`, `state/` and catalog of the other environment.
- **Observation through `apps`**: when two environments of one application run on a node, the short name `apps status <application-id>` returns `ambiguous-target`; a particular environment is chosen with the exact selector `apps status <project>/<deployment>/<environment>/<target>` (for example, `apps status <app>/primary/stage/<app>`).
