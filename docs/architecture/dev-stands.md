---
title: Development stands (devkit-dev) and node parking
description: Unified systemd development stands from devkit.config.ts or devkit.dev.ts, conditional dependencies, oneshot jobs, ranked runtime lookup, and node park/wake policy.
type: architecture
status: active
created: 2026-11-23 21:38 +08:00
updated: 2026-12-09 19:54 +04:00
---

# Development stands (`devkit-dev`) and node parking

A shared Linux development node runs multiple development stands (`bun --watch`, `next dev`,
workers, migration jobs, and scheduled tasks) concurrently while keeping memory and disk bounded for
heavy queued runs. StitchDevKit uses one unified systemd model for development stands:

- **Repository declaration (`devkit.config.ts` or `devkit.dev.ts`):** the single source of truth for
  a stand's roles, commands, dependencies, readiness checks, and memory-pause classification,
  materialized into ownership-fenced systemd units by `devkit-dev`.
- **Node parking policy (`dev-stands.json` next to `apps-profile.json`):** idle thresholds,
  `recoverablePaths`, `wake`, `permanent`, and `autoPark`. When a stand entry omits `roles`, the
  node derives its roles directly from installed `devkit-dev` units whose
  `[X-StitchDevKit-DevStand]` section matches both `Id` and `Root`.

## Declaring a stand

`devkit-dev` discovers declarations by walking upward from `cwd` (or from `--config <path>`) in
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
  `stopTimeoutMs`, `memoryPause`, `readiness`).
- Listening presets (`bunApi`, `nextApp`) receive ports reserved from the node's reservation
  registry under `profile: 'development'` (`{ projectId: app.id, deploymentId: 'dev', environment:
  'development' }`, using `node-profile.json` `ports` or `DEFAULT_RESERVATION_RANGE`). Ports are
  injected into `PORT` and wired into automatic loopback HTTP readiness probes
  (`http://127.0.0.1:<port><health.path>`). Reservations are persisted under the
  `deployment-reservations` state lock only on mutating commands (`apply`, `up`, `restart`) and
  released on `remove`.
- When `role.dev` omits a command, `resolveRoleDevCommand` chooses `bun run dev` if the role's
  `package.json` defines a `dev` script, `bun x --no-install next dev` for `nextApp`, or
  `bun --watch <src-entry>` otherwise. String commands containing shell operators (`|&;<>`$()`) are
  refused with `dev-stand-executable-unsafe`.

### Lower-level `devkit.dev.ts` (`defineDevStand`)

Repositories needing custom unit names, conditional dependencies, oneshot jobs, or scheduled runs
declare `devkit.dev.ts` importing `defineDevStand` from `stitchdevkit/release/dev-stand`
(`dev-stand/contract.ts`):

- **Stand fields:** `id` (slug, refusing reserved infrastructure prefixes), `slice` (defaults to
  `dev-stands.slice`; built-in slices `system.slice`, `user.slice`, `machine.slice`, `root.slice`
  and reserved prefixes are refused), optional `envFile` (canonical repo-relative path), and
  `roles[]` (1..32 entries).
- **Role fields:** `id`, optional concrete `unit` (defaults to `<standId>-<roleId>-dev.service`,
  refusing `@.service` templates and reserved prefixes), `cwd`, optional `envFile`, `command: {
  executable, args }` (shell wrappers `sh`/`bash`/`dash`/`zsh`/`fish`/`ksh`/`csh`/`tcsh`/`ash`/`env`
  refused), `environment`, `memoryMb` (`MemoryMax=`), `stopTimeoutMs` (default 15 s),
  `restart`/`restartSec`/`restartBackoff`, `handshake` (`Type=notify`), `readiness` (loopback HTTP
  only: `127.0.0.1`, `localhost`, or `[::1]`), `dependsOn`, `memoryPause` (`pausable` | `keep` with
  non-empty `reason`), `job`, and `schedule`.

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

## `devkit-dev` CLI and introspection

Exposed as both `devkit-dev` and `devkit dev` (`dev-stand/bin.ts`):

```bash
devkit-dev explain [--json]                    # preview rendered units, slice, and waves (any OS)
devkit-dev apply [--sync-memory-policy]        # reconcile owned units and sync release-memory.json
devkit-dev up [role...] [--apply|--no-apply] [--force] [--sync-memory-policy]
devkit-dev down [role...]                      # stop roles in reverse dependency wave order
devkit-dev restart [role...] [--apply|--no-apply] [--force] [--sync-memory-policy]
devkit-dev status [role...] [--json]           # live state, PID, RSS, SHA-256 drift, pause holds
devkit-dev ready [role...] [--wait <s>] [--json]
devkit-dev ports [role...] [--json]
devkit-dev graph [--json]
devkit-dev logs [role...] [-f|--follow] [-n|--lines <count>]
devkit-dev remove [--sync-memory-policy]       # stop, disable, unlink owned units & prune policy
```

When no declaration exists in the directory ancestry, `devkit-dev` falls back to quick-run dispatch
(see [`quick-run.md`](./quick-run.md)).

- **`ready [role...] [--wait <seconds>] [--json]` (`dev-stand/overview.ts`):** checks every selected
  role's unit state (active for services, `active/exited` for jobs, armed timer for scheduled roles)
  and executes declared HTTP readiness probes (2 s probe timeout, 500 ms poll interval). Exits `0`
  once every selected role is ready, or `1` listing each unready role's `waitingOn` reason.
- **`ports [role...] [--json]`:** reads the listening TCP ports of all processes inside each
  selected role's systemd control group.
- **`graph [--json]`:** reports provider-first start wave `order`, per-role `dependsOn` conditions,
  monotonic `startedAtMs`/`activeAtMs` offsets relative to the earliest start, and `criticalChain`
  (tracing back from the last role to become active through its slowest active dependency).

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
  - tier 0: `preferredBinDirs` from `/etc/stitchdevkit/dev-stand-defaults.json`
    (`dev-stand-host-defaults/v1`, read with `O_NOFOLLOW`),
  - tier 1: shared system directories (`/usr/local/bin`, `/usr/bin`, `/bin`),
  - tier 2: other absolute `PATH` directories (ignoring empty or relative entries),
  - tier 3: `/root` (refused for non-root target accounts with `dev-stand-executable-unsafe`).
  Every intermediate directory and symlink hop is verified traversable by the target `User=`/`Group=`.
- **Fail-closed `--bun-path`:** an explicit `--bun-path` flag (or `bunPath` in
  `dev-stand-defaults.json`) is the **sole** candidate — never silently skipped or replaced. Any
  value that is not an absolute path, does not name a `bun` executable (directly or via its symlink
  target, `namesBun`), points to a forbidden shell/env launcher, is non-executable, or resolves to
  the compiled `devkit` binary itself fails closed with `dev-stand-executable-unsafe`.
- **Ownership fence & policy sync:** every rendered unit carries `[X-StitchDevKit-DevStand]` (`Id`,
  `Role`, canonical `Root`, `Digest`), `Slice=dev-stands.slice`, `KillMode=control-group`,
  `StandardOutput=journal`/`StandardError=journal`, and workspace `node_modules/.bin` prepended to
  `PATH`. `apply` and `remove` open unit files with `O_NOFOLLOW`, refuse to shadow vendor/host units
  or overwrite foreign/production units, and synchronize `/etc/stitchdevkit/release-memory.json`
  (`--sync-memory-policy`) while preserving other projects' entries.

## Node parking policy (`dev-stands.json`)

A development node holds several stands at once; idle stands retain memory, open ports, and
gigabytes of recoverable directories (`node_modules`, `.next`, build caches).

### Files on the node

| File | Purpose |
|---|---|
| `devkit.config.ts` or `devkit.dev.ts` (in each stand repository) | Single source of truth for a stand's processes, readiness, and memory pause classification, materialized into systemd units by `devkit-dev` |
| `dev-stands.json` (next to `apps-profile.json`, `node-dev-stands-policy/v1`) | Node parking policy over stands: idle thresholds, `recoverablePaths`, `wake`, `permanent`, `autoPark`, and optional explicit `kind: 'systemd'` roles for external units |
| `dev-stands/state.json` (in the node's `stateRoot`, `node-dev-stands-state/v1`) | Last observed state, active holds (`pin`), and statistics of freed bytes; updated atomically under the node's state lock |

When a stand entry in `dev-stands.json` omits `roles`, policy reading derives its roles directly
from installed regular non-symlink unit files whose `[X-StitchDevKit-DevStand]` section matches both
`Id` and `Root` (scheduled `Type=oneshot` roles resolve to their matching `.timer` unit). Explicit
`roles` entries accept **only** `kind: 'systemd'` for external units not managed by `devkit-dev`;
any other role kind (such as legacy `pm2` or `pidfile`) is refused by name with instructions to
declare roles in `devkit.dev.ts` or `devkit.config.ts`.

A separate policy file next to the profile keeps compatibility with strict readers of
`apps-profile.json`.

### States and transitions

| State | Meaning |
|---|---|
| `hot` | The roles are running, or fresh activity in sources/ports is recorded within the threshold |
| `idle` | The roles are running, there has been no activity for longer than the threshold; a candidate for auto-parking |
| `cold` | All roles are stopped, the recoverable directories are cleared |
| `pinned` | A hold (`pin`) is active on the stand until `until`; auto-parking and a manual `park` without releasing the hold are forbidden |
| `unknown` | A role whose unit is not loaded, or an error reading sources, ports or measuring `recoverablePaths` (fail-closed: auto-parking does not touch the stand) |

Permanent stands (`permanent: true`) are never parked or cleared.

Only a loaded systemd unit (`LoadState=loaded`) can be stopped or started. Any unloaded unit
(`LoadState=not-found`) or `systemctl show` failure is treated fail-closed as `unknown`: the stand
is not parked, no unit is stopped, and no files are deleted.

### Safe stopping, starting, and disk cleanup

- **Stopping `systemd` roles:** stops each unit via `systemctl stop` and waits until
  `LoadState=loaded` reports an inactive/stopped state with zero remaining tasks (`TasksCurrent`)
  within `stopTimeoutMs`, before touching any file on disk.
- **Starting `systemd` roles:** starts each unit via `systemctl start` and confirms it reaches
  `ActiveState=active` within `startTimeoutMs`.
- **Clearing `recoverablePaths`:** done through an anchored walk of segments (`O_DIRECTORY |
  O_NOFOLLOW`, no symlinks and no crossings between filesystems), a check that nothing is mounted in
  the tree, an atomic rename to `.devkit-parking-<uuid>`, and the deletion that follows.
- **Mount safety:** `/proc/self/mountinfo` detects mount points (including same-filesystem bind
  mounts) alongside `dev !== rootStat.dev`; an unreadable mount table on Linux is a refusal.
- **Leftover `.devkit-parking-*`:** ignored by the activity detector after `SIGKILL`, and removed by
  the next `park` or `sweep` under the stand's lock.
- **One operation per stand:** `park`, `wake`, `pin`, `unpin`, and `extend` take one stand lock. A
  `pin` arriving during parking waits for its end or receives `stand-busy`.

### Node interfaces

- **Node CLI:** `node-dev-stand <status|park|wake|pin|unpin|extend|sweep>` (also invoked from
  `stitchdevkit-apps-update.service` via `ExecStartPost=-<binRoot>/node-dev-stand sweep`).
- **Read-only reading:** the resident read socket exposes `node-dev-stands-read` with pure DTOs from
  `stitchdevkit/release/read-only` (without loading `engine` or `fs`). One `readNodeDevStands` call
  deduplicates source scans across stands sharing a `projectRoot`; the resident daemon bounds
  multi-GB `reclaimableBytes` walks behind a TTL/singleflight cache while keeping anchored path
  safety, live systemd role status, and pin state live on every read. A later schema version
  (`node-dev-stands-read/vN`, N ≥ 2 without leading zeros) returns
  `status: 'unsupported-domain-version'`; any malformed tag returns `malformed` at
  `result.schema`.
- **Socket refusal codes:**

  | `failure.code` | What is at the socket path | When this happens |
  |---|---|---|
  | `source-absent` | no file (`ENOENT`) | resident is not installed, stopped cleanly (`close()` on SIGTERM/SIGINT unlinks socket), or restarting |
  | `source-unavailable` | file exists, connection refused/dropped (`ECONNREFUSED`, `ECONNRESET`, EOF) | process died without cleanup (`SIGKILL`, OOM, crash) |
  | `delivery-failed` | any other connection error (for example `EACCES`) | reader lacks permission to reach the socket |

- **Host applications snapshot integration:** on Linux nodes, managed `systemd` dev-stand roles from
  `dev-stands.json` and `[X-StitchDevKit-DevStand]` unit files are projected into
  `host-apps-snapshot/v3` (`apps list` and `node-read.sock`) and `host-apps-presentation-asset-read`
  with anchored `.passport.json` identity and presentation, while keeping `node-dev-stands-read/v1`
  unchanged for park/wake/pin telemetry.
- **Remote hold:** runtime-owner accepts `dev-stand-pin`, `dev-stand-unpin`, and read-only
  `dev-stand-pin-grants` (`effect: 'read'`, returning `{ schema: 'dev-stand-pin-grants/v1', targets
  }`) under the dedicated narrow scope `dev-stand-pin` in `apps-profile.json`, without requiring
  `runtime-read` or opening `runtime-control`. A node whose descriptor omits `dev-stand-pin-grants`
  returns `400` (`operation is not declared`); an ungranted caller receives `403`, distinguished by
  `RuntimeOwnerRefusalError.status`.
