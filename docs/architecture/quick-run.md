---
title: Running a process without a declaration file (Quick Run and PM2 replacement)
description: Single-command process launcher backed by Linux systemd and macOS launchd with node defaults, standard isolation, shared inventory visibility, declaration export, and the 1-to-1 PM2 command replacement reference.
type: architecture
status: active
created: 2026-12-09 13:52 +04:00
updated: 2026-12-17 23:42 +04:00
---

# Running a process without a declaration file

For a single-file bot, worker, or small service, writing a declaration file upfront should not be
required. Quick Run (`devkit process ...` and `devkit-dev run ...`) launches any Bun script or
direct binary as a managed host service without creating any declaration file inside the project:
a `systemd` `.service` unit on Linux and a user-domain `launchd` LaunchAgent
(`~/Library/LaunchAgents/com.stitchdevkit.process.<name>.plist`, `gui/<uid>`) on macOS without
requiring `root`/`sudo`.

On Linux, every quick-run unit inherits node defaults, runs non-root by default, applies the
standard `systemd` isolation profile (`renderServiceConfinement`), restarts automatically on failure
with exponential backoff (`renderRestartDirectives`), writes logs to `journald`, and survives host
reboot (`systemctl enable --now`). On macOS, every quick-run LaunchAgent writes a `0o600` XML plist
validated by `parsePlistDict`, merges `.env` values into `EnvironmentVariables`, maps restart policy
to `KeepAlive` + `ThrottleInterval`, sets `RunAtLoad`, writes combined chronological logs to
`~/Library/Application Support/StitchDevKit/apps/logs/process/<name>.log`, and reloads cleanly via
`launchctl bootstrap`/`bootout`/`kickstart`. On both platforms, owned processes appear automatically
in the shared node inventory (`apps list`, `apps status`, `apps top`, and read-only node snapshots).

### The signed launcher on macOS

By default a LaunchAgent of `devkit process` and of `devkit dev` starts its command through the signed
StitchDevKit launcher (`~/Applications/StitchDevKit.app/Contents/MacOS/stitchdevkit-launcher`),
with `AssociatedBundleIdentifiers` naming the bundle (`com.stitchdevkit.agent`). macOS gives a
background job, its Login Items row and the permissions its processes ask for (local network,
files) to the program launchd starts. Started directly, every project's job would be filed under the
interpreter's signer and share its row and grants.

- **Launch.** The launcher spawns the command without disclaiming responsibility, forwards signals
  and waits for it, so `stop`, readiness and memory reads reach the same process tree as before.
- **Bundle.** The driver verifies the installed bundle before rendering and installs it again when
  it is missing or stale (`ensureSignedBundle`); tests stub it as `signedLaunchdLauncher`.
- **Migration.** A plist an earlier version wrote, started directly, is moved to the launcher in
  place: the launcher goes before the command, the association is added, every other key and the
  ownership marker stay (`signOwnedLaunchdPlist`). `devkit process run`/`start` re-render it,
  `restart` moves it and loads the job again, and `devkit dev` reads it as drift and rewrites it.
- **Refusal.** A plist that names the bundle without starting the launcher, or starts the launcher
  under another identifier, is refused with the reason instead of rewritten (`launchdJobLaunch`).

### A product application as the job

For a service implemented by an application, pass the absolute path of its main executable as
the command. On macOS, quote the entire path if it contains spaces.

```bash
devkit process run --name example-service -- "/Applications/Example App.app/Contents/MacOS/Example App" --service
```

The program must implement the service itself or manage its own child, forward termination
and wait for exit. The job starts the program exactly once. DevKit reads `CFBundleExecutable`
and `CFBundleIdentifier` from the enclosing bundle, checks the main executable's location and
requires a strict signature check against the Apple trust anchor and the same identifier.
An unsigned command, a different executable inside that bundle, or a conflicting identifier
fails this check. A plist with a separate `Program` key cannot override the verified command.
No CLI argument assigns an application's identity to an interpreter.

Before changing an existing job, save its original plist and running state. Check the owner
and the exact command, switch one job at a time, and compare the reported state, logs and
child processes. To reverse a change, stop the changed job, verify it is still yours and
restore that job's original file and load state. A launch change does not transfer privacy
permissions. Do not reset system-wide privacy or background-item settings.

The Login Items row and the responsible process are read on the Mac (`sfltool dumpbtm`,
`responsibility_get_pid_responsible_for_pid`); a record macOS cached under the interpreter keeps its
old parent until the executable path changes, which the launcher's path does.

When a single-command process grows into a project with roles and dependencies, `export` writes a
validated `devkit.dev.ts` declaration that launches the exact same command, environment, and limits.

## PM2 to DevKit replacement reference

Each legacy PM2 command maps to exactly one DevKit command:

| Legacy PM2 command | DevKit command | What it does |
|---|---|---|
| `pm2 start ./bot.ts` | `devkit process run ./bot.ts` | On Linux, renders an isolated, resource-bounded `.service` unit with `[X-StitchDevKit-QuickRun]` and runs `systemctl enable --now`. On macOS, writes a `0o600` LaunchAgent `.plist` (`RunAtLoad`) and bootstraps it in `gui/<uid>`. |
| `pm2 list` | `apps list` | Lists every managed application, DEV stand, and quick-run process on the node from the unified read contract (`host-apps-snapshot/v3`). |
| `pm2 status` | `devkit process status <name>` | Shows live active/sub state, PID, current memory, limits, and boot-enablement (`enabled`) for the named quick-run process. |
| `pm2 logs <name>` | `devkit process logs <name>` | Reads `journald` output on Linux or the LaunchAgent log file on macOS (`-n <lines>`, `-f`/`--follow`). |
| `pm2 restart <name>` | `devkit process restart <name>` | Restarts the owned service (`systemctl reset-failed` + `restart` on Linux; `launchctl kickstart -k` / `bootstrap` on macOS). Re-run `devkit process run` after editing `.env` on macOS so `EnvironmentVariables` are refreshed. |
| `pm2 stop <name>` | `devkit process stop <name>` | Stops the owned service (`systemctl stop` on Linux; `launchctl bootout` on macOS) while leaving its unit/plist file intact on disk. |
| `pm2 delete <name>` | `devkit process delete <name>` | Stops, disables/boots out, removes the owned `.service` or `.plist` file (plus `<name>.log*` and its rotated generations on macOS), and cleans up supervisor state. |
| `pm2 save` | `devkit process run ./bot.ts` | Persistence is automatic (`systemctl enable --now` on Linux; `RunAtLoad` in `~/Library/LaunchAgents/` on macOS), so there is no separate process-list dump step. |
| `pm2 startup` | `devkit process status <name>` | Boot/login persistence is handled directly by `systemd` (`WantedBy=multi-user.target`) or `launchd` (`RunAtLoad=true`); status reports `boot=enabled`. |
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
- `--cwd <dir>`: working directory (defaults to the caller's current directory). On Linux, paths under `/tmp`
  or `/var/tmp` are refused before writing a unit because `PrivateTmp=true` hides them at runtime.
- `--env KEY=VALUE`: repeatable single-line environment variable.
- `--env-file <path>`: regular, non-symlink file verified readable by the target POSIX account (passed via `EnvironmentFile=` on Linux; merged into `0o600` plist `EnvironmentVariables` on macOS).
- `--port <1..65535>`: injects `PORT=<port>` into the service environment and records it in
  ownership metadata.
- `--memory-mb <n>` / `--cpu-percent <n>`: cgroup limits (`MemoryMax=`, `CPUQuota=` on Linux; recorded in ownership metadata for `export` on macOS). When omitted,
  values come from `/etc/stitchdevkit/node-profile.json` (`defaults.memoryMb` /
  `defaults.cpuPercent`), falling back to `512` MiB and `100%`.
- `--user <name>` / `--group <name>` / `--allow-root`: POSIX identity on Linux (`gui/<uid>` runs as the invoking user without `sudo` on macOS). On Linux, precedence is explicit CLI
  flags, then `/etc/stitchdevkit/dev-stand-defaults.json`, then `/etc/stitchdevkit/node-profile.json`
  `service`, then the owner of `cwd`. Root (`uid 0`) is refused unless explicitly requested.
- `--bun-path <path>`: explicit absolute Bun binary path (otherwise resolved through the shared
  `dev-stand` host executable lookup, preferring shared system bin directories over `/root`).
- `--restart <on-failure|always|no>`: restart policy (default `on-failure` with 2 s base delay and
  5-step exponential backoff up to 60 s).
- `--stop-timeout-ms <1000..600000>`: graceful stop window before `SIGKILL` in milliseconds
  (default `15000`), written to `TimeoutStopSec=<ms>ms` on Linux `systemd` and
  `ExitTimeOut=<ceil(ms/1000)>` on macOS `launchd`, preserved by `export`, shown in `status`
  (`stop=<ms>ms` / `stopTimeoutMs`), and respected by stop/restart wait budgets.
- `--process-type <Background|Standard|Adaptive|Interactive>`: optional macOS `launchd`
  `ProcessType` key (derived from `LaunchdPlistConfigSchema.shape.processType`). Omitted by default
  so plists keep their exact bytes without `ProcessType`. Recorded in `stitchdevkit-quick-run:v1`
  ownership metadata (optional for existing plists without the field), surfaced in `status`/`list`
  (`processType=<type>` / `processType`), and reloaded via `bootout` + `bootstrap` when changed.
  Refused fail-closed on non-macOS hosts (`quick-run-args-invalid`) and omitted with a warning when
  exporting to `devkit.dev.ts`. Upgrade the host-installed `devkit` surface to `0.319.0` or later
  before setting `--process-type` on a macOS host, because earlier strict readers reject the new
  ownership key.
- `--json`: emits structured JSON for scripting and automation.

### macOS process log rotation

Because `launchd` appends to `StandardOutPath`/`StandardErrorPath` through an open descriptor
without rotating it, `packages/sdk/release/src/supervisor/launchd-log-rotation.ts` rotates
`~/Library/Application Support/StitchDevKit/apps/logs/process/<name>.log` in place once it exceeds
16 MiB (`LAUNCHD_PROCESS_LOG_MAX_BYTES`), preserving the inode under a non-blocking advisory
`flock`:

- The preceding bytes (capped at 16 MiB and aligned to a newline when trimming a larger file) are
  streamed to a `0o600` `.log.1` archive, shifting older generations up to 3 backups
  (`.log.1`..`.log.3`, `LAUNCHD_PROCESS_LOG_MAX_BACKUPS`).
- The trailing 256 KiB of whole lines (`LAUNCHD_PROCESS_LOG_KEPT_BYTES`, plus any bounded bytes
  appended during the archive copy) stay at offset `0` of `<name>.log`, and the file is truncated
  so active `O_APPEND` descriptors continue writing immediately after the retained tail.
- Rotation runs automatically during every scheduled `devkit update` (`apply` mode, every 15
  minutes, even when held or unbound, without failing the update on a per-file error), on
  `node-log-rotate` when the host profile uses `mode: "launchd"`, and on `devkit process run` /
  `restart`.
- Symlinks, non-regular files, and hardlinks are skipped untouched; non-regular staging or backup
  files fail closed without modifying the active log.
- `devkit process logs <name>` (`readLaunchdLogTail`) backfills from `.log.1`..`.log.3` within its
  byte budget when the active file holds fewer lines than requested. `devkit process delete <name>`
  removes `<name>.log`, any `.rotating` staging file, and numbered backup generations.

Shell wrappers (`sh`, `bash`, `dash`, `zsh`, `fish`, `env`, and similar) are refused; pass a `.ts`
or `.js` file directly (automatically invoked via verified `bun`) or a direct executable path.

## Ownership fencing and shared node visibility

Every service artifact written by Quick Run carries tamper-evident ownership metadata recording its
name, canonical `cwd`, declared command, environment settings, limits, restart policy, and SHA-256
body digest: an `[X-StitchDevKit-QuickRun]` section on Linux `systemd` units and a Base64-encoded
XML-safe `<!-- stitchdevkit-quick-run:v1:<base64> -->` marker on macOS `launchd` plists.

- **Ownership fence:** mutating operations (`run` overwrite, `restart`, `stop`, `delete`) open the
  service file with `O_NOFOLLOW` and refuse to modify or control any unit or LaunchAgent that lacks
  a matching ownership record or would shadow an existing host/vendor service.
- **Shared inventory:** `packages/sdk/release/src/host-apps/quick-run-discovery.ts` (Linux) and
  `packages/sdk/release/src/host-apps/launchd-dev-stand-discovery.ts` (macOS) project owned
  quick-run services into the same `HostAppsSnapshot` (`host-apps-snapshot/v3`) read path used by
  managed applications and DEV stands, with `identity.environment: "quick-run"`,
  `contract: "operator-v1"`, and truthful live process metrics (`systemd-cgroup` on Linux,
  `launchd-ps` on macOS).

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
