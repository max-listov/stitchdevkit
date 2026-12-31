---
title: Development stands (devkit dev) and node parking
description: Unified systemd development stands from devkit.config.ts or devkit.dev.ts, conditional dependencies, oneshot jobs, ranked runtime lookup, and node park/wake policy.
type: architecture
status: active
created: 2026-11-23 21:38 +08:00
updated: 2026-12-30 14:45 +04:00
---

# Development stands (`devkit dev`) and node parking

A shared Linux development node runs multiple development stands (`bun --watch`, `next dev`,
workers, migration jobs, and scheduled tasks) concurrently while keeping memory and disk bounded for
heavy queued runs. StitchDevKit uses one unified systemd model for development stands:

- **Repository declaration (`devkit.config.ts` or `devkit.dev.ts`):** the single source of truth for
  a stand's roles, commands, dependencies, readiness checks, memory-pause classification, and
  optional park/wake lifecycle overrides (`permanent`, `recoverablePaths`, `wake`, `activity`),
  materialized into ownership-fenced systemd units (`[X-StitchDevKit-DevStand]`) by `devkit dev`.
- **Host defaults (setting `stand-defaults`, [node-settings.md](./node-settings.md)):** optional node-wide defaults for
  `devkit dev` (`user`, `group`, `allowRoot`, `bunPath`, `preferredBinDirs`).
- **Node parking policy (setting `stand-parking`):** optional node-level parking defaults (`autoPark`,
  `permanentServices.projects`, `permanentServices.units`, `checkouts`) read only by node-level stand
  discovery. Every installed stand is discovered directly from its
  `[X-StitchDevKit-DevStand]` units and repository `.passport.json` — no separate per-stand
  inventory file is maintained on the node.

## Declaring a stand

`devkit dev` discovers declarations by walking upward from `cwd` (or from `--config <path>`) in
fixed order (`DEV_STAND_CONFIG_CANDIDATES` in `dev-stand/discover.ts`):

1. `devkit.dev.ts`
2. `devkit.config.ts`
3. `scripts/dev/stand-config.ts`
4. `scripts/dev/dev-stand.ts`

### From `devkit.config.ts` (`defineApp` with `development` profile)

Projects declared with `defineApp` from `stitchdevkit/app` need no separate `devkit.dev.ts`
(`dev-stand/from-app.ts`):

- `devStandFromApp` derives a complete `DevStandDeclaration` directly from `defineApp`'s `roles`,
  root `.env` (or `dev.envFile`), `dev.slice` (default `dev-stands.slice`), `env.plain`, and
  optional per-role `dev` overrides (`command`, `memoryMb`, `after`, `envFile`, `environment`,
  `stopTimeoutMs`, `memoryPause`, `readiness`, `reload`).
- Listening presets (`bunApi`, `nextApp`) receive ports reserved from the node's reservation
  registry under `profile: 'development'` (`{ projectId: app.id, deploymentId: 'dev', environment:
  'development' }`, using the setting `app-ports` or `DEFAULT_RESERVATION_RANGE`). Ports are
  injected into `PORT` and wired into automatic loopback HTTP readiness probes
  (`http://127.0.0.1:<port><health.path>`). Reservations are persisted under the
  `deployment-reservations` state lock only on mutating commands (`apply`, `up`, `restart`) and
  released on `remove`.
- Every role receives the addresses of the application beside its port (section
  [The addresses of an application](#the-addresses-of-an-application)).
- When `role.dev` omits a command, `resolveRoleDevCommand` chooses `bun run dev` if the role's
  `package.json` defines a `dev` script, `bun x --no-install next dev` for `nextApp`, or
  `bun --watch <src-entry>` otherwise. String commands containing shell operators (`|&;<>`$()`) are
  refused with `dev-stand-executable-unsafe`.
- When `app.migrate` declares `prisma(...)` and no role already uses the `prisma-generate` id,
  `devStandFromApp` prepends a shared oneshot job role `prisma-generate` (`job: { timeoutMs: 120_000 }`,
  `memoryPause: { mode: 'keep' }`) invoking `bun x --no-install devkit prisma generate` and adds
  `prisma-generate` to every runtime role's `dependsOn` ([`prisma-generation.md`](./prisma-generation.md)).

### The addresses of an application

Every role of a `defineApp` project is told where the application is, by the same names on a stand and
in a release on systemd (`app/role-addresses.ts`). A program reads them from its environment and needs
no package of DevKit for it.

| Variable | What it holds |
|---|---|
| `PORT` | The port this role listens on. |
| `PUBLIC_URL` | The address of this role in a browser. |
| `<ROLE>_URL` | The address of a role for a process of the same machine: `http://127.0.0.1:<port>`. |
| `<ROLE>_PUBLIC_URL` | The address of a role in a browser. |

- `<ROLE>` is the name of the role in `defineApp` in capitals, with `_` for every character that is
  not a letter or a digit: `admin-api` gives `ADMIN_API_URL`.
- An address is an origin, without a path and without a slash at the end.
- Every role, a worker and a scheduled one too, is told the addresses of all roles that listen. An API
  needs the address of the page that calls it as much as the page needs the API, so nothing is declared.
- The address in a browser is `https://<domain>` of the site `.passport.json` places the role on in
  this environment. Without one, a stand gives the loopback address and a release leaves the variable
  out. A release leaves it out too when several domains are placed on the role.
- A value `defineApp` sets under the same name wins: `env.plain`, the `env` of the role or its
  `dev.environment`. An environment file holds the values for a start without DevKit, so on a stand
  the port and the addresses win over it. In a release the private file of the node wins.
- Two roles whose names give one variable, such as `api` and `api-public`, are refused with
  `role-address-name-taken`.
- During a release `<ROLE>_URL` keeps the canonical port, also in the standby copy. A direct call can
  be refused while the role is switched; a call that has to wait instead goes through the traffic
  switch ([traffic-switch.md](./traffic-switch.md#role-to-role-calls)).

`devkit dev up` and `restart` end with one address to open, `Open <address>` (`address` in `--json`).
It is the first `nextApp` role, or the first role that listens where there is none. Before it is
printed the page is asked for once through its redirects (`dev-stand/open-page.ts`): readiness counts a
redirect as an answer, and the page behind it may be an error. A page that answers 5xx or not at all
ends the command with `dev-stand-page-failed`, the status and the last 20 lines of the log; the roles
keep running. A `devkit.dev.ts` stand has no page and prints no address.

### Lower-level `devkit.dev.ts` (`defineDevStand`)

Repositories needing custom unit names, conditional dependencies, oneshot jobs, or scheduled runs
declare `devkit.dev.ts` importing `defineDevStand` from `stitchdevkit/release/dev-stand`
(`dev-stand/contract.ts`):

- **Stand fields:** `id` (slug, refusing reserved infrastructure prefixes), `slice` (defaults to
  `dev-stands.slice`; built-in slices `system.slice`, `user.slice`, `machine.slice`, `root.slice`
  and reserved prefixes are refused), optional `envFile` (canonical repo-relative path), optional
  lifecycle overrides (`permanent`, `recoverablePaths`, `wake`, `activity`), and `roles[]`
  (1..32 entries).
- **Role fields:** `id`, optional concrete `unit` (defaults to `<standId>-<roleId>-dev.service`,
  refusing `@.service` templates and reserved prefixes), `cwd`, optional `envFile`, `command: {
  executable, args }` (shell wrappers `sh`/`bash`/`dash`/`zsh`/`fish`/`ksh`/`csh`/`tcsh`/`ash`/`env`
  refused), `environment` (wins over the environment files), `memoryMb` (`MemoryMax=`), `stopTimeoutMs` (default 15 s),
  `restart`/`restartSec`/`restartBackoff`, `handshake` (`Type=notify`), `readiness` (loopback HTTP
  only: `127.0.0.1`, `localhost`, or `[::1]`), `dependsOn`, `memoryPause` (`pausable` | `keep` with
  non-empty `reason`), `job`, `schedule`, and `reload`
  ([below](#a-role-that-answers-while-its-code-is-edited)).

### Conditional `dependsOn`, oneshot `job`s, and scheduled roles

- **Conditional dependencies (`dev-stand/role-dependencies.ts`):** each `dependsOn` item is either a
  bare role id or `{ role, condition }` with `condition: 'started' | 'healthy' |
  'completed-successfully'`. A bare id defaults to `completed-successfully` when targeting a `job`
  and `healthy` otherwise (`readiness` probe passed or `Type=notify` handshake received; a service
  with neither is healthy once active). Waiting for `completed-successfully` on a continuous service,
  or `started`/`healthy` on a job, is refused at declaration time. Dependencies bind only the roles
  started in one `up` invocation, and cyclic or unknown references are refused.
- **Oneshot jobs (`job: { timeoutMs }`, default 600 s):** run to completion during `up` (such as
  database migrations or seeds). Rendered as `Type=oneshot` with `RemainAfterExit=yes` so systemd
  retains success until `down`. A job must declare `memoryPause.mode: 'keep'` and forbids
  `readiness`, `handshake`, `restart`, `restartSec`, `restartBackoff`, and `schedule`. A non-zero
  job exit stops `up` with `dev-stand-job-failed`, systemd's `Result`, and the last 20 log lines
  before any dependent starts.
- **Scheduled roles (`schedule`, `dev-stand/scheduled-role.ts`):** rendered as a `Type=oneshot`
  service paired with `<unit>.timer`. Must declare `memoryPause.mode: 'keep'`, forbids continuous
  service fields, and cannot be depended on by another role.

### A role that answers while its code is edited

`bun --watch` ends the program at every saved file and starts it again in the same port. Where several
people or agents write in one tree, a server that takes seconds to start is refusing most of the time. A
role with `reload` goes on answering:

```ts
{
  id: 'api',
  cwd: 'packages/api',
  command: { executable: 'bun', args: ['src/index.ts'] },
  readiness: { kind: 'http', url: 'http://127.0.0.1:4100/health', timeoutMs: 30_000 },
  reload: { watch: ['packages/api/src', 'packages/shared/src'], portVariable: 'PORT' },
}
```

In `defineApp` it is `dev: { reload: { watch: [...] } }` of the role, and the variable of the port is the
one of the role.

| Field | What it says |
|---|---|
| `watch` | Directories and files, relative to the repository, whose change starts a new copy. |
| `portVariable` | The variable the program takes its port from. |
| `quietMs` | How long the sources stay unchanged before a copy starts; one second by default. |

The unit starts a supervisor of DevKit (`dev-stand/reload-supervisor.ts`), which starts the program:

1. The supervisor holds the port of the readiness address and passes each connection on byte for byte, a
   WebSocket too. The program gets a free port of the same address in `portVariable`.
2. When the sources have changed and rested, a second copy starts beside the one that serves. Saves that
   follow each other are one start; after ten quiet times without a pause it starts with what is there.
3. Once the new copy answers its readiness, new connections go to it. The earlier one is stopped when it
   has answered what it was asked, or after `stopTimeoutMs`.
4. A copy that ends, or is not ready within `readiness.timeoutMs`, is dropped. The earlier one goes on
   serving, and `devkit dev logs` has the error of the program and the line `the new code did not start`.

- **When nothing serves,** because the first start failed or the program ended soon after it was ready,
  the supervisor ends with 1 and `restart` of the role applies. A program that had served for ten seconds
  is started again at once; connections wait for it for up to 30 seconds.
- **Two copies run for the time of a start.** `memoryMb` has to hold both. Work the program does without
  being asked, such as a queue or a schedule, is done by both for that time: a role that may exist only
  once cannot reload.
- **What is watched** is compared every `quietMs` by time and size. Tests, hidden files, `node_modules`
  and temporary files of editors are passed over. A path named in `watch` itself is always read, so
  `packages/api/.env` can stand there: each copy reads the `.env` of its directory anew. A file named in
  `envFile` is read by the service manager, and a change to it needs `devkit dev restart`.
- **Refused at declaration:** no `readiness`, a command that is not `bun` with a program, `--watch` or
  `--hot`, a package script or `bun x`, and `job`, `schedule` or `handshake`. Next.js reloads by itself.
- **A heavy run of the node still stops the role** when it is listed in `pause-stands`
  ([shared-run-admission.md](./shared-run-admission.md)); a reload does not change that.

## `devkit dev` CLI and introspection

Exposed as both `devkit dev` and `devkit dev` (`dev-stand/bin.ts`):

```bash
devkit dev explain [--json]                    # preview rendered units, slice, and waves (any OS)
devkit dev apply [--sync-memory-policy]        # reconcile owned units and list them in the settings of the node
devkit dev up [role...] [--apply|--no-apply] [--force] [--sync-memory-policy]
devkit dev down [role...] [--persist]          # stop roles in reverse dependency wave order; --persist: also after a reboot
devkit dev restart [role...] [--apply|--no-apply] [--force] [--sync-memory-policy]
devkit dev status [role...] [--json]           # live state, PID, restarts, start, RSS, SHA-256 drift, pause holds
devkit dev ready [role...] [--wait <s>] [--json]
devkit dev ports [role...] [--json]
devkit dev graph [--json]
devkit dev logs [role...] [-f|--follow] [-n|--lines <count>] [--since <when>] [--match <text>] [--json]
devkit dev remove [role...] [--sync-memory-policy] # stop, disable, unlink owned units, prune memory policy
```

When no declaration exists in the directory ancestry, `devkit dev` refuses cleanly; use
`devkit process` for standalone ad-hoc background processes (see [`quick-run.md`](./quick-run.md)).

- **Roles by name.** `up <role>` and `restart <role>` write the units of that role and of what it depends
  on; `apply` writes all. `remove <role>` takes away the named roles, `remove --profile <name>` the ones that
  carry the profile, and the ports of the stand stay reserved. A role that an installed one depends on is
  not removed without it (`dev-stand-dependency-refused`). On macOS the log file of a role goes with it.
- **A port belongs to its role (`dev-stand/role-ports.ts`).** `up` and `restart` refuse with
  `dev-stand-port-taken` before they stop or start anything when another program listens on the port a
  role is asked for its readiness on; the refusal names the port, the role and the command that shows
  who holds it. A role is ready only when a process of its own listens there: of its cgroup on Linux, of
  its process tree on macOS. An answer alone does not count, so a command that hands the port to a
  process outside the unit, such as a container of a daemon, is never ready. Where the machine does not
  say whose a port is, because the command may not read the processes of others, nobody is accused: the
  port counts as unknown, and `ready` goes by the answer.
- **`ready [role...] [--wait <seconds>] [--json]` (`dev-stand/overview.ts`):** checks every selected
  role's unit state (active for services, `active/exited` for jobs, armed timer for scheduled roles)
  and executes declared HTTP readiness probes (2 s probe timeout, 500 ms poll interval). Exits `0`
  once every selected role is ready, or `1` listing each unready role's `waitingOn` reason.
- **`status [role...] [--json]` (`dev-stand/observe.ts`):** for each role its unit state, `mainPid`,
  `memoryCurrentBytes`, unit-file drift and pause hold, and two facts of its process:
  `restarts`, the restarts the supervisor made by itself since the role was last started by hand,
  or `null` when the supervisor does not say. It means the same on both: systemd's `NRestarts`,
  which `systemctl restart` sets back to 0 (measured on systemd 259); launchd's `runs` counts every
  spawn of the loaded job, `kickstart -k` included, so `devkit dev restart` records the count it
  left under the stand's state root (`dev-stand-launchd-starts/<unit>.json`) and the restarts are
  the spawns after it (`dev-stand/launchd-start-baseline.ts`); a bootstrap starts the count anew.
  And `startedAt`, when the running process started (ISO-8601, systemd's `ExecMainStartTimestamp`
  read in UTC, launchd's process start from `ps -o lstart`), or `null` when the role runs no process.
  Both are whole seconds rounded down: a process started at 08:52:19.077 reads `08:52:19.000Z`, so a
  start is compared with another moment at the second, not the millisecond. The text form prints them as `restarts=<n> since=<iso>`.
- **`logs [role...] [--since <when>] [--match <text>]` (`dev-stand/observe.ts`):** `--match` finds
  a literal, case-sensitive substring across the whole window: on Linux `journalctl --grep` searches
  it (newest first with `--reverse`, then turned oldest first), so `-n` bounds what is found, not
  what is looked at; on macOS the role's log and its rotated copies are read whole, keeping only the
  last `-n` lines that fall in the window and match. Reading the last 5,000 entries and filtering
  them found 22 of 210 matches in a day of a busy unit and said nothing about the rest. A read whose
  answer outgrows the 8 MiB a read may return refuses as `dev-stand-logs-output-budget-exceeded`,
  naming the units and what to ask instead. The node's target log read and the host apps journal
  search the same way.
- **`ports [role...] [--json]`:** reads the listening TCP ports of all processes inside each
  selected role's systemd control group.
- **`graph [--json]`:** reports provider-first start wave `order`, per-role `dependsOn` conditions,
  monotonic `startedAtMs`/`activeAtMs` offsets relative to the earliest start, and `criticalChain`
  (tracing back from the last role to become active through its slowest active dependency).

### A file that is in place and not in effect

`up` and `restart` write the units (Linux) or plists (macOS) of the whole profile and start only the roles
they were given. The other roles go on with the definition they were started from, while their files
already say what they should. `devkit dev status` compares both: `file=in-sync` is about the file, and
`EARLIER-DEFINITION` (`runsEarlierDefinition` in `--json`) says the role runs an earlier one. The next
`up` or `restart` that names the role starts it from its file; a role that runs its own definition is left
running by `up`.

- **systemd:** the unit file changed after the main process started. DevKit writes a unit only when its
  contents change.
- **launchd:** it reads a plist only when it loads the job, and `kickstart` runs what was loaded. DevKit
  records each plist it rewrites without loading the job (`<stateRoot>/launchd-pending-definitions/`), and
  compares the command `launchctl print` shows with the plist's. The record ends when the job is loaded
  again, and at the next boot.
  A role whose signed launcher was replaced on disk counts too
  ([node-update.md](./node-update.md#the-signed-bundle)).

## Subprocess loader, ranked `bun` lookup, and ownership fence

- **Bounded subprocess evaluation (`dev-stand/subprocess-loader.ts`):** whether invoked from the
  compiled host binary (`/$bunfs/`) or from a repository's `node_modules/.bin/devkit` (`devkit dev`),
  `loadDevStandDeclaration` evaluates the declaration in an external `bun --no-env-file` subprocess
  (30 s timeout, 2 MiB output cap). Imports resolve against the repository's own `node_modules`,
  declaration stdout cannot pollute `--json`, and the loader exits immediately after writing its
  result file so open timers/clients never stall evaluation.
- **Single ranked `bun` lookup (`dev-stand/executable.ts`):** both the declaration loader
  (`resolveBunForDeclarationLoader`) and unit `ExecStart=` rendering (`resolveDevStandExecutablePath`)
  share `rankedBunCandidates` and `hostExecutableLookup`. Bare `bun` candidates are ranked across
  four tiers:
  - tier 0: `preferredBinDirs` of the setting `stand-defaults`,
  - tier 1: shared system directories (`/usr/local/bin`, `/usr/bin`, `/bin`),
  - tier 2: other absolute `PATH` directories (ignoring empty or relative entries),
  - tier 3: `/root` (refused for non-root target accounts with `dev-stand-executable-unsafe`).
  Every intermediate directory and symlink hop is verified traversable by the target `User=`/`Group=`.
- **Fail-closed `--bun-path`:** an explicit `--bun-path` flag (or `bunPath` in
  `stand-defaults`) is the **sole** candidate — never silently skipped or replaced. Any
  value that is not an absolute path, does not name a `bun` executable (directly or via its symlink
  target, `namesBun`), points to a forbidden shell/env launcher, is non-executable, or resolves to
  the compiled `devkit` binary itself fails closed with `dev-stand-executable-unsafe`.
- **Ownership fence & policy sync:** every rendered unit carries `[X-StitchDevKit-DevStand]` (`Id`,
  `Role`, canonical `Root`, optional `Lifecycle` when declared, `Digest`), `Slice=dev-stands.slice`,
  `KillMode=control-group` (`mixed` for a role with `reload`), `StandardOutput=journal`/`StandardError=journal`, and workspace
  `node_modules/.bin` prepended to `PATH`. `apply` and `remove` open unit files with `O_NOFOLLOW`,
  refuse to shadow vendor/host units or overwrite foreign/production units, and put the units
  into the settings `pause-stands` and `keep-stands` (`--sync-memory-policy`) beside other projects' entries.

## Node parking and discovery

A development node holds several stands at once; idle stands retain memory, open ports, and
gigabytes of recoverable directories (`node_modules`, `.next`, build caches).

### Files on the node

| File | Purpose |
|---|---|
| `devkit.config.ts` or `devkit.dev.ts` (in each stand repository) | Single source of truth for a stand's processes, readiness, memory pause classification, and optional lifecycle overrides (`permanent`, `recoverablePaths`, `wake`, `activity`), materialized into `[X-StitchDevKit-DevStand]` systemd units by `devkit dev` |
| `settings.json` ([node-settings.md](./node-settings.md)) | `stand-defaults` for `devkit dev`, `stand-parking` for node discovery, and the lists `pause-stands` and `keep-stands`; changed with `devkit settings` |
| `dev-stands/state.json` (in the node's `stateRoot`, `node-dev-stands-state/v1`) | Last observed state, active holds (`pin`), and statistics of freed bytes; updated atomically under the node's state lock |

Node discovery (`discoverNodeDevStands` in `node/dev-stands/policy-store.ts`) scans installed
regular non-symlink unit files carrying `[X-StitchDevKit-DevStand]` (scheduled `Type=oneshot` roles
without `RemainAfterExit=yes` resolve to their paired `.timer` unit), groups roles by `Id`, checks
that `Root` and `Lifecycle` agree across units of the same stand, and resolves `projectId` from each
stand's anchored `.passport.json` (falling back to `Id` when absent). Unconfigured lifecycle fields
default to `permanent: false` and `recoverablePaths: ['node_modules']`, and an absent
`stand-parking` means `autoPark: { enabled: false, defaultIdleAfterSeconds: 3600 }`.

### Checkouts without roles

A node also holds checkouts that run nothing: projects a migration installed and nobody works in,
each with its own `node_modules`. When `stand-parking` declares `checkouts`, discovery adds every
checkout under its roots as a stand without roles (`node/dev-stands/checkouts.ts`):

```json
{
  "schema": "dev-stand-parking/v1",
  "autoPark": { "enabled": true, "defaultIdleAfterSeconds": 7200 },
  "checkouts": { "roots": ["/srv/projects"], "idleAfterSeconds": 43200, "recoverablePaths": ["node_modules", ".next"] }
}
```

A checkout is a directory with `.git` (a directory, or the file of a worktree) and a regular
`package.json`, at the root or up to two levels below it. Discovery does not descend into a
checkout, a hidden directory, `node_modules` or a symbolic link, and refuses a walk past 4096
directories (`policy-unreadable`) rather than parking part of a node. The root of an installed stand
stays that stand's, and a checkout that a service unit of the node runs from or runs a program of
(`WorkingDirectory=`, `RootDirectory=`, the program of an `Exec…=` line, in the unit directory) is
left to that unit: a timer's job DevKit did not install starts again between two sweeps and would
find its dependencies gone. A checkout's id is its path below the root (`work/app` → `work-app`), with a
digest of the path added when it would repeat another's; its project is read from its
`.passport.json`, so `permanentServices.projects` keeps an infrastructure checkout as it is.
`idleAfterSeconds` (default 43200, twelve hours) is measured as for any stand, from the sources and
the runs in the tree, and for a checkout also from its recoverable directories themselves: an
install into a project nobody edited is work started there, not a leftover to remove at the next
sweep. `recoverablePaths` defaults to `node_modules`. Without `checkouts` nothing
but the installed stands is read.

### States and transitions

| State | Meaning |
|---|---|
| `hot` | The roles are running, and a run works in the stand's tree or fresh activity in sources/ports is recorded within the threshold |
| `idle` | The roles are running, there has been no activity for longer than the threshold; a candidate for auto-parking |
| `cold` | All roles are stopped, the recoverable directories are cleared |
| `pinned` | A hold (`pin`) is active on the stand until `until`; auto-parking and a manual `park` without releasing the hold are forbidden |
| `unknown` | A role whose unit is not loaded, or an error reading sources, ports or measuring `recoverablePaths` (fail-closed: auto-parking does not touch the stand) |

Permanent stands (`permanent: true`) are never parked or cleared.

A run is the stand's activity when its working directory is the stand's root or under it, read
from `/proc/<pid>/cwd` of the admitted process or of the first process of an unadmitted run scope
(`node/dev-stands/activity.ts`). A run elsewhere on the node neither keeps the stand hot nor dates
its `since`. A run whose directory the node cannot read heats no stand, and holds the park of every
one: parking deletes files, so a run that might be in the tree stops it.

A park is also held by any process that works in the tree, admitted or not: an agent's shell, a dev
server started by hand, an editor's language server, a program run from the tree with its working
directory elsewhere (`node/dev-stands/tree-processes.ts`). The park reads `/proc/<pid>/cwd` and
`/proc/<pid>/exe` of every process before it stops the roles, passing over its own process and its
ancestors and the stand's own roles (the processes of its role units and the main process of each
role with its descendants), and again after the roles have stopped, with no exception but its own.
A process in another mount namespace (a container with the tree bind-mounted) is not seen by its
paths. A process there refuses the park as `stand-active-run`,
naming up to five of them; a process whose directory the node cannot read refuses it as
`activity-unavailable`.

Only a loaded systemd unit (`LoadState=loaded`) can be stopped or started. Any unloaded unit
(`LoadState=not-found`) or `systemctl show` failure is treated fail-closed as `unknown`: the stand
is not parked, no unit is stopped, and no files are deleted.

A read observes the roles of every stand with one `systemctl show` naming all their units, and
takes each record by the `Id` it states. A unit the batch does not answer for by its own name (an
alias answers under the unit it points at) and a batch that fails are asked unit by unit, so the
status is the one a lone `systemctl show` gives.

### Safe stopping, starting, and disk cleanup

- **Stopping `systemd` roles:** stops each unit via `systemctl stop` and waits until
  `LoadState=loaded` reports an inactive/stopped state with zero remaining tasks (`TasksCurrent`)
  within `stopTimeoutMs`, before touching any file on disk.
- **Starting `systemd` roles:** starts each unit via `systemctl start` and confirms it reaches
  `ActiveState=active` within `startTimeoutMs`.
- **Clearing `recoverablePaths`:** done through an anchored walk of segments (`O_DIRECTORY |
  O_NOFOLLOW`, no symlinks and no crossings between filesystems), a check that nothing is mounted in
  the tree, an atomic rename into a descriptor-pinned staging directory outside the Git working tree
  (`<stateRoot>/dev-stands/parking/<scope>`, falling back on the same filesystem to a private
  staging directory outside the enclosing Git root or `<gitDir>/devkit-parking/<scope>` so
  `git status` never sees untracked `.devkit-parking-*` entries), and the mount-verified recursive
  deletion that follows.
- **Mount safety:** `/proc/self/mountinfo` detects mount points (including same-filesystem bind
  mounts) alongside `dev !== rootStat.dev`; an unreadable mount table on Linux is a refusal.
- **Leftover `.devkit-parking-*`:** removed from external/git-dir staging locations and legacy
  in-tree locations by the next `park` or `sweep` under the stand's lock; any legacy in-tree
  `.devkit-parking-*` left by earlier versions is also ignored by the activity detector.
- **One operation per stand:** `park`, `wake`, `pin`, `unpin`, and `extend` take one stand lock. A
  `pin` arriving during parking waits for its end or receives `stand-busy`.
- **Wake as the tree's owner:** a wake started as root runs the install and the build as the owner of
  the stand's root, with that account's `HOME`, `USER` and `LOGNAME`, without root's Bun and cache
  variables (`BUN_INSTALL`, `XDG_*`, `TMPDIR`) and without root's home on `PATH`
  (`runuser -u <owner> -- env …`, `node/dev-stands/wake-command.ts`), so a wake never leaves root's
  files in another account's tree and fills the owner's own Bun cache. Any other account runs them
  as itself.
- **Thaw before `up`:** `devkit dev up` and `restart` in the tree of an installed stand that a park
  cleared (`node_modules` absent and among its `recoverablePaths`) first run the stand's wake install
  and build, as the tree's owner, under the stand's lock, record the wake (so the next sweep counts
  the idle time from it) and say so in one line (`node/dev-stands/thaw.ts`). Roles started without
  their dependencies would fail at their first import. A tree that still has them is left without
  reading the node; only the stand units are read, not the policy's checkouts; a thaw that ran and
  failed stops the command, while a node that cannot say whether the stand is parked (a neighbour's
  unreadable unit, an unreadable record) is said in one line and does not hold it. The thaw checks no
  headroom; `node-dev-stand wake` does.

### Control from every surface

Every way to start, stop, restart or remove a stand role reaches the same method, `devkit dev` in
the root the stand is declared in (`apps-control/methods.ts`):

| Surface | What runs |
|---|---|
| `devkit dev up\|down\|restart\|remove` in the repository | the method itself |
| `devkit apps`, keys `u`, `s`, `r`, `d` on a stand role or group | the method in the stand's root, placed from the unit's `[X-StitchDevKit-DevStand]` section |
| `devkit process start\|stop\|restart\|remove`, and the same keys on a quick run | the quick-run lifecycle (`quick-run/lifecycle.ts`) |
| `app-control` of the runtime owner, a typed StitchWire call | the console's own routing (`apps/typed-control.ts`), so the same methods and refusals |

So the dependency order of roles, the memory-pause guard, the locks and the refusals are the same
whichever surface asked: a role a running dependent still needs is refused with
`dev-stand-dependency-refused` from the console as from the terminal. The console reaches the
service manager directly only for units that are not a stand's or a quick run's, for removing some
units of a stand, and for removing a stand whose repository is gone, which is refused for start,
stop and restart (`dev-stand-declaration-missing`). On macOS the console controls LaunchAgents
directly.

| Action | What it changes |
|---|---|
| start (`up`) | starts the roles in dependency waves and enables them, so they start at boot |
| stop (`down`) | stops the roles in reverse waves; they start again at the next boot |
| stop to stay down (`down --persist`) | also disables them: they stay down after a reboot until `up` |
| restart | stops and starts the roles in their waves |
| remove | the whole stand: units and memory policy (section "Removal") |

Each kind of application takes the actions its owner defines:

| Application | start | stop | restart | remove |
|---|---|---|---|---|
| dev stand role | `devkit dev up` | `devkit dev down` (`--persist`) | `devkit dev restart` | the whole stand, `devkit dev remove` |
| quick run | restarts its unit, which runs the command it was registered with | stops its unit | restarts its unit | `devkit process remove` |
| catalog deployment | the service manager, journaled | the service manager, journaled | the operator restart under its locks (`devkit apps restart`) | refused: a deployment leaves the node by retiring its release |

A catalog deployment is not a DevKit-owned process the way a stand is: its units are the release's,
so the console starts and stops them through the service manager, journals the request, and leaves
removal to the release that installed them.

What starts at boot is systemd's enablement of each role's unit (a scheduled role's timer), and
nothing else records it. `apply` enables the units it installs and leaves the rest as they are, so
reconciling a stand does not turn back on a role kept down. `node-snapshot-read` names it per role
as `stands.items[].startsAtBoot`. The console's stop is `down`, for now; a stop that must survive a
reboot is `devkit dev down --persist`, or a typed call with `persist`.

### Removal

A stand is removed by `devkit dev remove` in its repository, or by `remove` (`d`) on its group or
role in `devkit apps`. Both end the same way:

- the owned units are stopped, disabled and unlinked, and systemd is reloaded;
- a role the declaration names whose unit is already gone counts as removed, not as a refusal, so a
  stand whose units were deleted by hand is removed too; a unit nobody declares and no file proves
  is still refused;
- the removed units leave `pause-stands` and `keep-stands`.

Once its units are unlinked, the stand immediately disappears from node discovery without editing
any separate inventory file.

### Control journal

Every request to start, stop, restart or remove an application of the node is recorded in
`<stateRoot>/apps-control/` (`apps-control-record/v1`, `apps-control/journal.ts`): `devkit apps`,
`devkit dev`, `devkit process`, `devkit apps restart`, the console's restart, the typed call, and
the node's park and wake (`node-dev-stand park|wake`, surface `node-dev-stand`). DevKit's own
park of an idle stand is recorded under surface `auto-park` with actor `unknown`: no person or
agent asked. A restart systemd makes after a crash is the unit's `Restart=` policy, not a request,
and appears among the node's `app.*` events rather than in this journal.

| Field | What it says |
|---|---|
| `phase` | `requested` before the request runs, `finished` after, with one `requestId` |
| `action`, `surface` | `start`, `stop`, `restart` or `remove`, and the command that asked |
| `target` | kind (`dev-stand`, `ad-hoc`, `deployment`, `units`; `v1` wire compatibility keeps `quick-run` on disk while readers normalize to `ad-hoc` / `devkit-process`), id, roles and units |
| `actor` | who asked: an agent, a person, CI or unknown, as the release actor is resolved |
| `origin` | host, account and uid, pid, working directory, terminal and SSH client address |
| `caller` | the StitchWire service of a typed call, as the node verified it; `null` otherwise |
| `outcome`, `detail`, `durationMs` | `ok`, `failed`, `cancelled`, `unsupported` or `refused`, with the reason |

`node-snapshot-read` names each application's last finished request as `apps.items[].lastControl`,
and the inspector of `devkit apps` shows it as `Last action`.

A request the journal cannot record is refused before it runs (`apps-control-audit-unwritable`);
a `finished` record that cannot be written leaves the request's result as it was. The journal
keeps two files of 4 MiB each and is carried to the node event journal as `app.control`.

Because `<stateRoot>/apps-control/current.jsonl` is shared on a live node by both the machine CLI
and project-local `node_modules/.bin/devkit` installations across consecutive minor releases,
`sequencedJournal` separates file corruption (`corrupt`: unterminated trailing line, malformed
JSON, structurally invalid record, or sequence regression) from contract evolution: structurally
valid `apps-control-record/v1` entries carrying newer enum values or additive fields and newer
`apps-control-record/v2+` records are skipped during reads while advancing `lastSequence` so appends
never collide or fail with a false `corrupt` diagnosis, while unrelated schemas fail explicitly with
`incompatible-contract`. While `apps-control-record/v1` remains the shared wire format, writers emit
the `v1`-closed wire tokens (`quick-run`) on disk so earlier `v1` checkouts continue reading and
appending cleanly, and readers normalize them to `devkit-process` / `ad-hoc`.

### Node interfaces

- **Node CLI:** `node-dev-stand <status|park|wake|pin|unpin|extend|sweep>` (also invoked from
  `stitchdevkit-apps-update.service` via `ExecStartPost=-<binRoot>/node-dev-stand sweep`).
  `status` answers without the bytes a park would free: `reclaimableBytes` is `null`, and `0` only when
  nothing recoverable is there. `status --sizes` walks every tree for them, tens of seconds on a node with
  many stands.
- **Read-only reading:** the resident read socket exposes `node-dev-stands-read` with pure DTOs from
  `stitchdevkit/release/read-only` (without loading `engine` or `fs`). One `readNodeDevStands` call
  deduplicates source scans across stands sharing a `projectRoot`; the resident daemon bounds
  multi-GB `reclaimableBytes` walks behind a singleflight cache while keeping anchored path
  safety, live systemd role status, and pin state live on every read. A byte count is kept until a
  recoverable path changes its inode or modification time (an install that adds or removes entries
  changes it), a park or a wake happens, or six hours pass (one round over 29 stands and 22 GB is
  27 s of a core); a source scan is reused for five minutes, with initial expirations staggered
  across ten buckets inside that five-minute window (never exceeding the TTL) so stands warmed
  together on startup do not expire and re-walk all at once, and `scanStandSources` uses
  `readdirSync(..., { withFileTypes: true })` to skip directory and symlink `lstatSync` calls.
  Unchanged unit roles, checkout paths and node unit declarations are memoized by stat fingerprint.
  Whether a recoverable path is there is
  read on every read, under one held walk per parent directory (`inspectStandRecoverablePresence`):
  opening and resolving the stand's root again for each of its paths cost 40 ms of a core per read
  on 28 stands, one walk per parent 23 ms.
  Both answer what the read shows and decide nothing: the sweep that parks measures the tree and
  walks its sources itself, so a resident read costs a node with 28 stands one source walk every
  five minutes rather than one per read. The resident runs one byte walk at a time: after a restart every count
  is cold, and a walk per stand started at once left other reads waiting behind all of them on every
  turn of the event loop. A read waits up to its inline budget only for the walk that runs now; a
  stand whose walk is queued behind another reads `reclaimableBytes: null` until its walk is done.
  A later schema version
  (`node-dev-stands-read/vN`, N ≥ 2 without leading zeros) returns
  `status: 'unsupported-domain-version'`; any malformed tag returns `malformed` at
  `result.schema`.
- **Socket refusal codes:**

  | `failure.code` | What is at the socket path | When this happens |
  |---|---|---|
  | `source-absent` | no file (`ENOENT`) | resident is not installed, stopped cleanly (`close()` on SIGTERM/SIGINT unlinks socket), or restarting |
  | `source-unavailable` | file exists, connection refused/dropped (`ECONNREFUSED`, `ECONNRESET`, EOF) | process died without cleanup (`SIGKILL`, OOM, crash) |
  | `delivery-failed` | any other connection error (for example `EACCES`) | reader lacks permission to reach the socket |

- **Host applications snapshot integration:** on Linux and macOS nodes, managed dev-stand roles
  from installed `[X-StitchDevKit-DevStand]` unit files and `stitchdevkit-dev-stand:v1` LaunchAgent
  plists are projected into `host-apps-snapshot/v4` (`management: 'declared'`, `identity.environment`
  taken from `deploymentEnvironment`, defaulting to `'development'`) and
  `host-apps-presentation-asset-read` with anchored `.passport.json` identity and presentation,
  while keeping `node-dev-stands-read/v1` unchanged for park/wake/pin telemetry.
- **Cross-platform declarations, profiles, and boot policy:** a single `devkit.dev.ts` (or `dev`
  section in `defineApp`) can declare roles across Linux and macOS:
  - `platforms?: ('linux' | 'darwin')[]` restricts a role to specific host OSes (omitted means
    both). Validation of macOS `.app` executable paths containing spaces, optional `memoryPause`,
    and bare `<slug>` `unit` names depends strictly on `role.platforms` (`['darwin']`), never on
    the host running the validator. `processType` (`Background | Standard | Adaptive | Interactive`)
    is accepted on roles targeting macOS and refused on linux-only roles. `processName` is the name
    shown for the processes of the role instead of its unit
    ([quick-run.md](./quick-run.md#the-name-a-process-is-shown-under-on-macos)). On Linux the unit starts Bun or Node
    through a link with that name (`<state>/dev-stand-names/<unit>/process-names/<name>`), and the kernel shows its
    first 15 characters. A stand that is there gets the name at its next `apply` or `up`.
  - `profiles?: string[]` groups roles under `--profile <name>`. Every `dependsOn` edge `A -> B`
    must satisfy `platforms(A) ⊆ platforms(B)` and, when `B.profiles` is set,
    `profiles(A) ⊆ profiles(B)`. Running `apply`, `up`, `down`, `restart`, `status`, `ready`,
    `ports`, `graph`, `logs`, or `explain` with `--profile <name>` selects matching roles plus
    their transitive dependencies on the current OS, while stale-unit cleanup and
    the lists of stands always observe all roles declared for the current OS so sibling
    profiles are never stopped or deleted.
  - `boot?: 'auto' | 'manual'` (default `'auto'`) controls boot/login persistence: `manual` omits
    `systemctl enable` on Linux and sets `RunAtLoad=false` + `launchctl disable` after kickstart
    on macOS. `devkit dev down --persist` disables selected units on Linux and selected LaunchAgents
    via `launchctl disable` on macOS, reporting disabled units in `offAtBoot`.
  - `deploymentEnvironment?: 'development' | 'local'` (default `'development'`) is persisted in
    ownership metadata when non-default and projected into `HostAppRow.identity.environment`.
  - **Repo-anchored `cwd` and `desktop-dev` boundary:** `role.cwd` remains strictly relative to the
    repository root (`RelativeCwdSchema`); external-directory daemons or interactive desktop dev
    shells managed by `stitchdevkit/release/desktop-dev` either run from the repository root with
    their data path passed via environment variable or stay ad-hoc under
    `devkit process --project <id>`.
- **Remote hold:** runtime-owner accepts `dev-stand-pin`, `dev-stand-unpin`, and read-only
  `dev-stand-pin-grants` (`effect: 'read'`, returning `{ schema: 'dev-stand-pin-grants/v1', targets
  }`) under the dedicated narrow scope `dev-stand-pin` in `profile.json`, without requiring
  `runtime-read` or opening `runtime-control`. A node whose descriptor omits `dev-stand-pin-grants`
  returns `400` (`operation is not declared`); an ungranted caller receives `403`, distinguished by
  `RuntimeOwnerRefusalError.status`.
- **Typed control:** runtime-owner accepts `app-control` (`POST /apps/control`, `effect: 'write'`)
  under the narrow scope `app-control`: `{ action, kind: 'dev-stand' | 'quick-run', units, persist?,
  operator? }`, answered `{ status, detail? }` (`apps-control/contract.ts`). Each unit is a target of
  its own, so a grant names the units `node-snapshot-read` lists and a call naming one unit outside
  it is refused whole with `403`. `persist` keeps stopped stand roles down after a reboot, as
  `devkit dev down --persist`, and goes with `stop` only. `operator` is the person or agent the
  caller acts for; the journal records it as `actor` beside the verified `caller`, and a call without
  it as `unknown`, never as the owner process. The scope opens no runtime operation and no pin.

## What Next.js left in a stopped stand

DevKit removes what Next.js left inside discovered `[X-StitchDevKit-DevStand]` stands and
parking-policy checkouts (`node/dev-stands/next-output-discovery.ts` finds it,
`next-cache-retention.ts` plans, `next-cache-apply.ts` removes). A running stand keeps everything.

**Where it is looked for.** `.next` is known by its name. `distDir` can name any other directory, so
beside a `next.config.*` every directory is asked by its content: `dev` in it holds a
`build-manifest.json` and a `prerender-manifest.json`, or the directory itself holds a `BUILD_ID` and a
`build-manifest.json`. An output deeper in the application (`build/site`) is taken from the line
Next.js writes into `next-env.d.ts`. The `dist` of another bundler has none of these and stays. An
output outside its application is not looked for.

**What goes, and when.**

| Kind in the plan | What it is | Goes from |
|---|---|---|
| `next-dev`, `next-diagnostics` | `dev` and `diagnostics` inside the output directory | a stand whose roles for that application are stopped |
| `next-build` | the whole output directory, with a build or a cache in it | a stand that sleeps and comes back without it |
| `interrupted-removal` | what a killed removal had already renamed | the same stands |

A stand sleeps when the node may park it, all its roles are stopped and none of its
`recoverablePaths` is left on the disk; otherwise the plan says `stand-awake`. A stand that declares no
recoverable path never sleeps in this sense. It comes back without a build when it has a `wake.build`,
when its role runs `next dev` or the `dev` script and none runs `next start` or the standalone server,
or when `recoverablePaths` names the output. For a checkout without roles `.next` in the policy means
the Next.js output of every package. Otherwise the plan says `needed-to-start`: a role with a command
of its own does not tell whether it serves the build, and `recoverablePaths` or `wake.build` in the
stand's declaration answers it.

`node-dev-stand sweep` does it by itself: every walk removes what a stopped stand has not written for
24 hours, and sooner when the disk is short
([shared-run-admission.md](./shared-run-admission.md#a-full-disk-refuses-the-run-and-build-directories-have-a-quota)).
It prints each directory it removed, `--json` answers with `disk`, and a cleanup that failed ends the
walk with exit code 1. The two commands are the same work by hand, with a plan to read first:

- `devkit dev-stand-next-cache-plan [--max-age-hours <n>] [--json]` inspects stands read-only
  (writing no lock files or disk mutations) and prints a digest-bound `dev-stand-next-cache-plan/v1`
  (default idle age: 24 hours). Each directory found is checked against: owning role status (matched by unit `WorkingDirectory=`,
  falling back fail-closed to all roles), active `release-memory` pauses (`memory-paused`), active
  DevKit runs in the stand tree (`active-run`), `/proc` `cwd`/`exe`/`fd` liveness (`live`, or
  fail-closed `liveness-unmeasurable`), existing stand lock (`occupied`), an active pin (`pinned`), and symlink/mount safety.
- `devkit dev-stand-next-cache-apply --plan <file> [--json]` verifies the unchanged `planId`,
  acquires `withDevStandLock` non-blockingly per stand, finds the directory again, re-verifies every guard (live role status,
  memory pauses, active runs, `/proc`, exact `dev`/`ino` identity, nanosecond `lastUsedAt` age (the latest write; a search or a copy that
  only reads the files does not make a cache used), and
  single-mount anchored walk), atomically renames expired targets to `.devkit-next-cache-removing-<uuid>`
  beside them under the lock, removes the staged tree outside the lock, and emits `dev-stand-next-cache-receipt/v1`.
- Browser-safe tolerant reader contracts (`CompatibleDevStandNextCachePlanSchema`,
  `CompatibleDevStandNextCacheReceiptSchema`) are exported from `stitchdevkit/release/contracts` and
  `stitchdevkit/release/read-only`.
