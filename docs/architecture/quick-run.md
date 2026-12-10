---
title: Running a process without a declaration file (Quick Run and PM2 replacement)
description: Single-command systemd process launcher with node defaults, standard isolation, shared inventory visibility, declaration export, and the 1-to-1 PM2 command replacement reference.
type: architecture
status: active
created: 2026-12-09 13:52 +04:00
updated: 2026-12-09 13:52 +04:00
---

# Running a process without a declaration file

For a single-file bot, worker, or small service, writing a declaration file upfront should not be
required. Quick Run (`devkit process ...` and `devkit-dev run ...`) launches any Bun script or
direct binary as a managed `systemd` `.service` unit without creating any declaration file inside
the project.

Every quick-run unit inherits node defaults, runs non-root by default, applies the standard
`systemd` isolation profile (`renderServiceConfinement`), restarts automatically on failure with
exponential backoff (`renderRestartDirectives`), writes logs to `journald`, survives host reboot
(`systemctl enable --now`), and appears automatically in the shared node inventory (`apps list`,
`apps status`, `apps top`, and read-only node snapshots).

When a single-command process grows into a project with roles and dependencies, `export` writes a
validated `devkit.dev.ts` declaration that launches the exact same command, environment, and limits.

## PM2 to DevKit replacement reference

Each legacy PM2 command maps to exactly one DevKit command:

| Legacy PM2 command | DevKit command | What it does |
|---|---|---|
| `pm2 start ./bot.ts` | `devkit process run ./bot.ts` | Renders an isolated, resource-bounded `.service` unit with `[X-StitchDevKit-QuickRun]`, reloads `systemd`, and runs `systemctl enable --now`. |
| `pm2 list` | `apps list` | Lists every managed application, DEV stand, and quick-run process on the node from the unified read contract (`host-apps-snapshot/v3`). |
| `pm2 status` | `devkit process status <name>` | Shows live `ActiveState`/`SubState`, PID, current memory, limits, and boot-enablement (`enabled`) for the named quick-run process. |
| `pm2 logs <name>` | `devkit process logs <name>` | Reads `journald` output for the unit (`-n <lines>`, `-f`/`--follow`). |
| `pm2 restart <name>` | `devkit process restart <name>` | Clears any spent start-limit failure and restarts the owned `systemd` unit. |
| `pm2 stop <name>` | `devkit process stop <name>` | Stops the owned `systemd` unit while leaving its unit file intact on disk. |
| `pm2 delete <name>` | `devkit process delete <name>` | Stops, disables, removes the owned `.service` file, reloads `systemd`, and clears failed state for that unit. |
| `pm2 save` | `devkit process run ./bot.ts` | Persistence is automatic: unit creation always runs `systemctl enable --now`, so there is no separate process-list dump step. |
| `pm2 startup` | `devkit process status <name>` | Boot persistence is handled directly by `systemd` (`WantedBy=multi-user.target`); status reports `boot=enabled` (`systemctl is-enabled`). |
| `pm2 monit` | `apps` | Opens the live interactive host operator console (`apps top` sorts every process on the node by current memory). |

To inspect only declaration-free quick-run units (without managed applications or DEV stands), run
`devkit process list`. The same subcommands are also reachable through `devkit-dev run`,
`devkit-dev list`, `devkit-dev stop`, `devkit-dev delete`, `devkit-dev export`, and
`devkit-dev quick <subcommand>`.

## Launch options and node defaults

```bash
devkit process run ./bot.ts
devkit process run --name demo-bot --port 4010 --env MODE=polling --memory-mb 512 ./bot.ts
devkit process run --name worker --cwd /srv/example/worker --env-file .env -- bun ./worker.ts --once
```

Launcher flags precede the target command; everything from the command token onward (or after `--`)
is passed verbatim to the process:

- `--name <slug>`: explicit lowercase unit slug (`<name>.service`). When omitted, DevKit derives a
  deterministic slug from the working directory and script/binary name and refuses reserved
  infrastructure prefixes (`stitchdevkit-*`, `stitchwire*`, `devkitbuild*`, `devkit-standby*`) and
  standby unit suffixes (`*-standby.service`).
- `--cwd <dir>`: working directory (defaults to the caller's current directory). Paths under `/tmp`
  or `/var/tmp` are refused before writing a unit because `PrivateTmp=true` hides them at runtime.
- `--env KEY=VALUE`: repeatable single-line environment variable.
- `--env-file <path>`: regular, non-symlink file verified readable by the target POSIX account.
- `--port <1..65535>`: injects `PORT=<port>` into the service environment and records it in
  ownership metadata.
- `--memory-mb <n>` / `--cpu-percent <n>`: cgroup limits (`MemoryMax=`, `CPUQuota=`). When omitted,
  values come from `/etc/stitchdevkit/node-profile.json` (`defaults.memoryMb` /
  `defaults.cpuPercent`), falling back to `512` MiB and `100%`.
- `--user <name>` / `--group <name>` / `--allow-root`: POSIX identity. Precedence is explicit CLI
  flags, then `/etc/stitchdevkit/dev-stand-defaults.json`, then `/etc/stitchdevkit/node-profile.json`
  `service`, then the owner of `cwd`. Root (`uid 0`) is refused unless explicitly requested.
- `--bun-path <path>`: explicit absolute Bun binary path (otherwise resolved through the shared
  `dev-stand` host executable lookup, preferring shared system bin directories over `/root`).
- `--restart <on-failure|always|no>`: restart policy (default `on-failure` with 2 s base delay and
  5-step exponential backoff up to 60 s).
- `--json`: emits structured JSON for scripting and automation.

Shell wrappers (`sh`, `bash`, `dash`, `zsh`, `fish`, `env`, and similar) are refused; pass a `.ts`
or `.js` file directly (automatically invoked via verified `bun`) or a direct executable path.

## Ownership fencing and shared node visibility

Every unit written by Quick Run carries an `[X-StitchDevKit-QuickRun]` section recording its name,
canonical `cwd`, declared command, environment settings, limits, restart policy, and SHA-256 body
digest.

- **Ownership fence:** mutating operations (`run` overwrite, `restart`, `stop`, `delete`) open the
  unit file with `O_NOFOLLOW` and refuse to modify or control any unit that lacks a matching
  `[X-StitchDevKit-QuickRun]` section or would shadow an existing host/vendor unit.
- **Shared inventory:** `packages/sdk/release/src/host-apps/quick-run-discovery.ts` projects owned
  quick-run units into the same `HostAppsSnapshot` (`host-apps-snapshot/v3`) read path used by
  managed applications and DEV stands, with `identity.environment: "quick-run"`,
  `contract: "operator-v1"`, and live cgroup metrics (`MemoryCurrent`, `MemoryMax`, `CPUUsageNSec`,
  `TasksCurrent`, `NRestarts`).

## Graduating to a typed declaration (`export`)

When a process needs multiple roles, dependency ordering, or repository-checked configuration,
export its live quick-run unit into a validated `devkit.dev.ts`:

```bash
devkit process export demo-bot --out /srv/example/demo-bot/devkit.dev.ts
```

The generated file imports `defineDevStand` from `stitchdevkit/release/dev-stand`, preserves the
command, arguments, inline environment, relative `envFile`, memory limit, stop timeout, and restart
policy, and is validated against `DevStandDeclarationSchema` before writing. Pass `--force` to
overwrite an existing file, or omit `--out` to print the declaration to standard output.

## Related specifications

- [`systemd-migration.md`](./systemd-migration.md) — Migrating production applications and shared DEV stands from PM2 to systemd
- [`host-apps-operator.md`](./host-apps-operator.md) — Unified `apps` operator surface and `host-apps-snapshot/v3` contract
- [`dev-stands.md`](./dev-stands.md) — Parking and waking development stands on shared hosts
