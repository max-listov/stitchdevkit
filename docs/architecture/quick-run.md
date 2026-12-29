---
title: Running an ad-hoc process without a declaration file (PM2 replacement)
description: Single-command ad-hoc process launcher backed by Linux systemd and macOS launchd with node defaults, standard isolation, shared inventory visibility, declaration export, and the 1-to-1 PM2 command replacement reference.
type: architecture
status: active
created: 2026-12-09 13:52 +04:00
updated: 2026-12-28 23:35 +04:00
---

# Running a process without a declaration file

For a single-file bot, worker, or small service, writing a declaration file upfront should not be
required. `devkit process` launches any Bun script or direct binary as an ad-hoc managed host
service (`management: 'ad-hoc'`) without creating any declaration file inside the project:
a `systemd` `.service` unit on Linux and a user-domain `launchd` LaunchAgent
(`~/Library/LaunchAgents/com.stitchdevkit.process.<name>.plist`, `gui/<uid>`) on macOS without
requiring `root`/`sudo`.

On Linux, every ad-hoc process unit inherits node defaults, runs non-root by default, applies the
standard `systemd` isolation profile (`renderServiceConfinement`), restarts automatically on failure
with exponential backoff (`renderRestartDirectives`), writes logs to `journald`, and survives host
reboot (`systemctl enable --now`). On macOS, every ad-hoc LaunchAgent writes a `0o600` XML plist
validated by `parsePlistDict`, merges `.env` values into `EnvironmentVariables`, maps restart policy
to `KeepAlive` + `ThrottleInterval`, sets `RunAtLoad`, writes combined chronological logs to
`~/Library/Application Support/StitchDevKit/apps/logs/process/<name>.log`, and reloads cleanly via
`launchctl bootstrap`/`bootout`/`kickstart`. On both platforms, owned processes appear automatically
in the shared node inventory (`apps list`, `apps status`, `apps top`, and read-only node snapshots).

### The signed launcher on macOS

By default a LaunchAgent of `devkit process` and of `devkit dev` starts its command through the signed
StitchDevKit launcher (`~/.local/libexec/StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher`),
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
  A plist that starts the launcher at its previous place, `~/Applications/StitchDevKit.app`, is moved the
  same way; an installation moves all of them at once
  ([node-update.md](./node-update.md#moving-out-of-applications)).
- **Refusal.** A plist that names the bundle without starting the launcher, or starts the launcher
  under another identifier, is refused with the reason instead of rewritten (`launchdJobLaunch`).

### The name a process is shown under on macOS

macOS shows a process under the name of the file it runs, so every job used to be one more `bun`. A
job of `devkit process` and of `devkit dev` runs under its own name, together with everything it
starts as `bun`, `bunx` or `node`: `api-live` for Bun and `api-live-node` for Node.

- **How.** The signed launcher names the job at every start. It clones Bun and Node into
  `~/.local/state/stitchdevkit/process-names/<label>/` under the name of the job and puts them first in
  `PATH`. On APFS a clone takes no space, and the signature stays valid. The runtime itself is never
  touched: a hard link would change its metadata while an update verifies it.
- **An existing job** needs a restart and nothing else: its plist does not change, because launchd
  tells the launcher the label. A project does not have to upgrade its DevKit.
- **The name** is the launchd label without `com.stitchdevkit.dev.` or `com.stitchdevkit.process.`. macOS
  shows the first 31 characters of a longer one. Activity Monitor takes a name of 15 characters or more from
  the path the process was started by, when that is a full path, so the launcher starts the job by the path of the
  named file. `process.argv0` is that path. A role of a stand sets a shorter name with
  `processName`. Bun decides by the end of its name what it is, so a name that ends in `node` or
  `bunx` gets `-bun`. Node always ends in `-node`, because its tools ask for that: a longer name is cut
  before it, and a dot becomes a dash.
- **Beside the named file** lie `bun` and `bunx`, or `node`, `npm` and `npx`. A program that puts the directory
  of `process.execPath` on `PATH` finds them there, and what it starts has the name of the job too.
- **An upgrade** of Bun or Node is followed at the next start, also when launchd restarts the job by
  itself. A process that runs keeps its runtime.
- **A name never stops a start.** When one cannot be made, the log of the job says why and the job runs
  as `bun`.
- **`devkit run`** shows its command under the project and the label of the run. A name longer than 31
  characters keeps its beginning and ends in four characters of its digest, so two long labels stay two names.
- **Removal.** Removing a job removes its name. `devkit update` removes what was left: the name of a job
  whose plist is gone, and of a run not started for a day, once no process runs under it.
- **What stays `bun`:** a program started by a full path, also when a wrapper script holds it, and one started through a login shell that
  sets `PATH` anew. For a name of 15 characters or more it is also one whose starter looks up the full path of `bun`
  itself, as `Bun.which` and `Bun.$` do: `ps` has the name there and Activity Monitor does not. `devkit doctor --processes [--json]` lists them with the job and the reason, and
  exits 1.

In a named job `process.execPath` is the clone. Code that asks whether it runs in Bun reads
`process.versions.bun`, not the name of the file.

Linux names a process by the word it was started with, and there nothing changes: systemd and the
cgroup already say whose it is.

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
| `pm2 start ./bot.ts` | `devkit process run ./bot.ts` | On Linux, renders an isolated, resource-bounded `.service` unit with `[X-StitchDevKit-QuickRun]` and runs `systemctl enable --now` (or `systemctl start` without enabling when `--no-boot` is set). On macOS, writes a `0o600` LaunchAgent `.plist` (`RunAtLoad` unless `--no-boot`) and bootstraps it in `gui/<uid>`. |
| `pm2 restart <name> --update-env` | `devkit process update <name> --env K=V` | Updates env vars (`--env`/`--unset-env`), `--env-file`, `--port`, limits, `--restart`, `--process-type`, `--environment`, `--project`, `--boot`/`--no-boot`, or `--readiness` in place without re-entering the command or `cwd` (`--no-restart` updates only the unit/plist; `--dry-run` previews without mutating). |
| `pm2 list` | `apps list` | Lists every managed application, declared DEV stand, and ad-hoc process on the node from the unified read contract (`host-apps-snapshot/v4`). |
| `pm2 status` | `devkit process status <name>` | Shows live active/sub state, PID, environment, current memory, limits, and truthful boot enablement (`systemctl is-enabled` on Linux, `launchctl print-disabled` on macOS). |
| `pm2 logs <name>` | `devkit process logs <name>` | Reads or filters (`-n`, `-f`/`--follow`, `--since`, `--match`) `journald` output on Linux or rotated LaunchAgent log files on macOS; `--flush` truncates macOS log files in place preserving inode. |
| `pm2 restart <name>` | `devkit process restart <name>` | Restarts the owned service (`systemctl reset-failed` + `restart` on Linux; `launchctl kickstart -k` / `bootstrap` on macOS). Re-run `devkit process update` or `run` after editing `.env` on macOS so `EnvironmentVariables` are refreshed. |
| `pm2 stop <name>` | `devkit process stop <name> [--persist]` | Stops the owned service (`systemctl stop` on Linux; `launchctl bootout` on macOS) while leaving its unit/plist file intact on disk; `--persist` also disables boot/login auto-start (`systemctl disable` / `launchctl disable`). |
| `pm2 delete <name>` | `devkit process delete <name>` | Stops, disables/boots out, removes the owned `.service` or `.plist` file (plus `<name>.log*` and its rotated generations on macOS), and cleans up supervisor state. |
| `pm2 save` | `devkit process run ./bot.ts` | Persistence is automatic (`systemctl enable --now` on Linux; `RunAtLoad` in `~/Library/LaunchAgents/` on macOS), so there is no separate process-list dump step. Pass `--no-boot` for on-demand processes. |
| `pm2 startup` | `devkit process status <name>` | Boot/login persistence is handled directly by `systemd` (`WantedBy=multi-user.target`) or `launchd` (`RunAtLoad=true`); status reports honest `boot=enabled`, `boot=disabled`, or `boot=unknown`. |
| `pm2 monit` | `apps` | Opens the live interactive host operator console (`apps top` sorts every process on the node by current memory). |

To inspect only declaration-free ad-hoc units (without managed releases or declared DEV stands), run
`devkit process list`. Declared development stands remain under `devkit dev`, unified project-wide
control (`start`, `stop`, `restart`, `logs`) lives under `devkit apps`, and one-shot shared
run-queue jobs remain under `devkit run`.

### Explicit boundaries (intentional non-goals in `devkit process`)

- **Schedules / cron:** periodic tasks stay in typed `devkit.dev.ts` (`schedule`) or release
  declarations where missed-run policies, timers, and failure receipts are declared explicitly.
- **File watching:** hot-reload and watch loops belong to the native language/framework runtime
  (`bun --watch`, `next dev`, `tauri dev`), never a second supervisor file-watcher daemon. A server that
  has to answer while it is edited is a stand role with `reload`
  ([dev-stands.md](./dev-stands.md#a-role-that-answers-while-its-code-is-edited)).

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
- `--environment <slug>`: optional deployment environment slug (for example `local`, `development`,
  `stage`, `production`; defaults to `local` and refuses the reserved legacy value `quick-run`).
  Omitted from unit/plist metadata when left at default `local` so existing bytes stay unchanged;
  legacy units/plists without the field read back as `environment: "local"` with
  `management: "ad-hoc"`.
- `--project <id>`: optional explicit lowercase project id (`/^[a-z0-9-]+$/`, max 64 characters)
  used to bind an ad-hoc process to a project when its `cwd` sits outside any repository (or to
  override repository `.passport.json` grouping). Omitted by default so unit and plist bytes stay
  unchanged without the flag. Recorded in `[X-StitchDevKit-QuickRun]` (`Project=`) on Linux and in
  `stitchdevkit-quick-run:v1` (`project`, optional for existing plists) on macOS, surfaced in
  `status`/`list` (`project=<id>` / `project`), and noted with a warning on `export`. Upgrade the
  host-installed `devkit` surface before setting `--project` on a macOS host, because earlier strict
  readers reject the new ownership key.
- `--cwd <dir>`: working directory (defaults to the caller's current directory). On Linux, paths under `/tmp`
  or `/var/tmp` are refused before writing a unit because `PrivateTmp=true` hides them at runtime.
- `--env KEY=VALUE`: repeatable single-line environment variable.
- `--env-file <path>`: regular, non-symlink file verified readable by the target POSIX account (passed via `EnvironmentFile=` on Linux; merged into `0o600` plist `EnvironmentVariables` on macOS). A name that `--env` or `--port` also gives has the value of the option on both systems: on Linux those values are then loaded last, from a `0600` file in the state folder of the node.
- `--port <1..65535>`: injects `PORT=<port>` into the service environment and records it in
  ownership metadata.
- `--memory-mb <n>` / `--cpu-percent <n>`: cgroup limits (`MemoryMax=`, `CPUQuota=` on Linux; recorded in ownership metadata for `export` on macOS). When omitted,
  values come from the setting `app-budget`, falling back to `512` MiB and `100%`.
- `--user <name>` / `--group <name>` / `--allow-root`: POSIX identity on Linux (`gui/<uid>` runs as the invoking user without `sudo` on macOS). On Linux, precedence is explicit CLI
  flags, then the setting `stand-defaults`, then `app-account`,
  then the owner of `cwd`. Root (`uid 0`) is refused unless explicitly requested.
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
  (`processType=<type>` / `processType`), reloaded via `bootout` + `bootstrap` when changed, and
  preserved directly in `devkit.dev.ts` on `export`. Refused fail-closed on non-macOS hosts
  (`quick-run-args-invalid`). Upgrade the host-installed `devkit` surface to `0.319.0` or later
  before setting `--process-type` on a macOS host, because earlier strict readers reject the new
  ownership key. Set `Interactive` for a service a person is waiting on, such as the dev server behind
  an open window: without the key macOS runs the job below the apps a person opened, and on a loaded
  Mac it may get no processor for minutes. It is not the default, because every background job would
  then compete with those apps as an equal, and only the project knows which of its jobs has a window.
- `--no-boot` / `--boot <auto|manual>`: controls whether the service starts automatically at boot
  or login (`auto` by default). With `--no-boot`, Linux starts the unit without `systemctl enable`
  (disabling it if previously enabled) and macOS renders `RunAtLoad=false`, starts the job once via
  `kickstart`, and runs `launchctl disable` so login does not respawn it. `stop --persist` applies
  the same boot/login disablement when stopping an existing service.
- `--readiness <loopback-http-url>`: optional loopback HTTP URL (`http://127.0.0.1`,
  `http://localhost`, or `http://[::1]`, without credentials) polled after start/restart until healthy
  or fail-fast when the process crashes/exits (`quick-run-readiness-failed`); external URLs are
  refused (`quick-run-args-invalid`).
- `--dry-run`: runs full validation, preflight, and rendering without creating directories, writing
  unit/plist files, rotating logs, calling `systemctl`/`launchctl`, or appending to the control audit
  journal; prints the rendered unit/plist (or JSON payload with `contents` and `contentSha256`).
- `--json`: emits structured JSON for scripting and automation.

### macOS process log rotation

Because `launchd` appends to `StandardOutPath`/`StandardErrorPath` through an open descriptor
without rotating it, `packages/sdk/release/src/supervisor/launchd-log-rotation.ts` and
`packages/sdk/release/src/supervisor/launchd-log-maintenance.ts` rotate every active `*.log` under
both `~/Library/Application Support/StitchDevKit/apps/logs/process/` and
`~/Library/Application Support/StitchDevKit/apps/logs/dev-stand/<stand>/` in place once a file
exceeds 16 MiB (`LAUNCHD_PROCESS_LOG_MAX_BYTES`), preserving the inode under a non-blocking advisory
`flock`:

- The preceding bytes (capped at 16 MiB and aligned to a newline when trimming a larger file) are
  streamed to a `0o600` `.log.1` archive, shifting older generations up to 3 backups
  (`.log.1`..`.log.3`, `LAUNCHD_PROCESS_LOG_MAX_BACKUPS`).
- The trailing 256 KiB of whole lines (`LAUNCHD_PROCESS_LOG_KEPT_BYTES`, plus any bounded bytes
  appended during the archive copy) stay at offset `0` of `<name>.log`, and the file is truncated
  so active `O_APPEND` descriptors continue writing immediately after the retained tail.
- Rotation runs automatically during every scheduled `devkit update` (`apply` mode, every 15
  minutes, even when held or unbound, without failing the update on a per-file error), on
  `node-log-rotate` when the host profile uses `mode: "launchd"`, on `devkit process run` /
  `restart`, and on `devkit dev up` / `restart` on macOS.
- `devkit process logs <name> --flush` truncates a macOS LaunchAgent log file to 0 bytes in place
  under the same advisory `flock` without breaking open descriptors (refused on Linux journald logs).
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
  ad-hoc services into the same `HostAppsSnapshot` (`host-apps-snapshot/v4`) read path used by
  managed releases and declared DEV stands, with `management: "ad-hoc"`, honest
  `identity.environment` (default `"local"`, or explicit `--environment`), a deterministic
  normalized `targetId` derived from the process name (upgrading from the legacy `"process"` stub
  resets persisted log cursors once), `contract: "operator-v1"`, and truthful live process metrics
  (`systemd-cgroup` on Linux, `launchd-ps` on macOS). For ad-hoc processes started inside a
  monorepo subdirectory, passport discovery walks upward from canonical `cwd` to locate the
  enclosing repository's `.passport.json` (anchoring `projectId`, `repositoryId`, and presentation
  assets at that root) while stopping at any non-missing `.passport.json` entry (failing closed on
  broken or symlinked files), `.git`, `$HOME`, `tmpdir`, `/`, or filesystem mount boundaries;
  explicit `--project <id>` takes precedence over `.passport.json` when set. DEV stands keep strict
  exact-root passport reads with no upward traversal.

## Graduating to a typed declaration (`export`)

When a process needs multiple roles, dependency ordering, or repository-checked configuration,
export its live quick-run unit into a validated `devkit.dev.ts`:

```bash
devkit process export demo-bot --out /srv/example/demo-bot/devkit.dev.ts
devkit process export --project demo-app --out /srv/example/demo-app/devkit.dev.ts
```

The generated file imports `defineDevStand` from `stitchdevkit/release/dev-stand`, preserves the
command, arguments, inline environment, relative `envFile`, relative `cwd` (in `--project` batch
exports), memory limit, stop timeout, restart policy, `boot`, `processType`, and `readiness`, and is
validated against `DevStandDeclarationSchema` before writing. Pass `--force` to overwrite an
existing file, or omit `--out` to print the declaration to standard output.

## Related specifications

- [`systemd-migration.md`](./systemd-migration.md) — Migrating production applications and shared DEV stands from PM2 to systemd
- [`host-apps-operator.md`](./host-apps-operator.md) — Unified `apps` operator surface and `host-apps-snapshot/v4` contract
- [`dev-stands.md`](./dev-stands.md) — Parking and waking development stands on shared hosts
