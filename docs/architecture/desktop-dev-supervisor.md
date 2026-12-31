---
title: Desktop development supervisor
description: Consumer-agnostic process-group owner, Vite dev-server supervision, thin macOS bundle runner, restart gate and readiness checks.
type: architecture
status: active
created: 2026-12-04
updated: 2026-12-30 16:18 +04:00
---

# Desktop development supervisor

`stitchdevkit/release/desktop-dev` provides a consumer-agnostic supervision primitive for local
desktop development stacks (such as Tauri paired with a Vite dev server under `launchd`).
Consumer identity, paths, commands, bundle metadata, lockfiles and active-work predicates enter
strictly through `defineDesktopDevStack`.

## Stack declaration

`defineDesktopDevStack` validates every absolute path (`repositoryRoot`, `logDirectory`,
`appDataDirectory`, `restartGate.sealDirectory`, optional overlay/icon/plist/entitlements,
lockfiles and Cargo lock files) with strict Zod schemas (`z.strictObject` and `absolutePath`) and
normalizes defaults:

- `nativeLogEnvVar` defaults to `DEVKIT_DESKTOP_DEV_NATIVE_LOG` and `appLogLevel` defaults to
  `info`.
- `ownerCommandMatcher` (`RegExp` or predicate function) identifies the stack's own owner process
  so a recycled PID running an unrelated command never blocks a fresh start.
- `manager` configures `launchd` (`kind: 'launchd'`, `label`, optional `domain`, `plistPath`,
  addressed through the shared `LAUNCHCTL` path); `launchd` is the sole supported process manager.
- `restartGate` holds `sealDirectory` and an optional consumer-supplied `activeWork()` predicate.

## Process-group owner and zombie-safe ownership proof

`startDesktopDevOwner` writes `owner pid <pid> starting` to `DevLogWriter` before running any check
(and logs `owner failed: <message>` if startup fails before the group launches), retires any
orphaned previous process group, settles surviving own-repository bundle apps through the restart
gate (`settleSurvivingBundleApps`, recording `DEV_APP_OUTLIVED_GROUP` with a `ps` snapshot of
survivors and runners, and failing closed with `DEV_RESTART_WORK_ACTIVE` if active work keeps a
survivor open), starts `appCommand` inside a detached process group of its own, merges child
stdout/stderr and the read-write native log FIFO (`openLogFifo`) into a daily/size-rotating
gzip-archived log (`DevLogWriter`), records supervision facts into `events/dev-<YYYY-MM-DD>.jsonl`
(`createDevEventJournal`), watches declared `lockfiles` (`watchLockfiles`: told by the file system, it compares
`fileSha256OrNull` once a lockfile has stood still for the settle time), and drains the group on leader exit (`onDesktopDevLeaderExit`).

When a non-online manager entry fails before or during startup, `diagnoseOwnerFailure` inspects the
last `owner failed` line after the last `owner pid <pid> starting` line in `stack.logFile`, falls
back to the manager's error log path when provided, and otherwise reports `nothing written` naming
the checked files.

`retireDesktopDevGroup` refuses to signal any group unless every live non-zombie member runs
inside the canonicalized `repositoryRoot` (resolved with `realpathSync`). It resolves all member
working directories in a single asynchronous batched `lsof -a -p <pids> -d cwd -Fpfn` call
(`parseLsofCwdByPid`, accepting only `n<path>` lines immediately following `fcwd` and parsing
stdout even when `lsof` exits `1` because a sibling PID exited mid-query). When `lsof` returns no
working directory for a member, `processGone` decides whether the process vanished (`ESRCH`) or
became an unreaped zombie (`Z*` state in `ps`). `processGone` never treats `EPERM` as gone, so a
live foreign-UID process always fails closed with `DEV_GROUP_OWNERSHIP_UNPROVEN`. `groupGone`
checks `ps -axo pid=,pgid=,stat=` for the absence of non-zombie group members on both Linux and
macOS. On owner exit, `openLogFifo`'s `drainAndStop({ quietMs, maxMs })` drains buffered runner
shutdown lines until quietness or ceiling before closing `DevLogWriter`, keeping the event loop
unpinned on exit.

## File-sealed restart gate

`prepareDesktopDevRestart` and `awaitDesktopDevRestart` prevent restarts from interrupting active
in-app work without requiring live RPC to a potentially unresponsive runtime:

1. If the desktop app is not running, the gate returns `no-app`.
2. When a `holder` PID is supplied, `placeRestartSeal` atomically writes `<holder>.json` in
   `sealDirectory` before `activeWork()` is inspected. The application writes its active-work
   trace first and reads `readActiveRestartSeals` afterwards, establishing an ordering barrier in
   both directions.
3. If `activeWork()` returns any active item, the gate lifts its seal and throws a typed
   `DesktopDevError` with code `DEV_RESTART_WORK_ACTIVE`. `awaitDesktopDevRestart` retries only
   on that error code until `waitMs` expires.
4. Seals expire automatically when their holder exits or past `RESTART_SEAL_TTL_MS`.

## Dev-server supervision and stale-module detection

`startViteSupervisor` supervises a Vite child process tree using `watchVite`, `walkPage` and
`httpProbeDevServer`:

- **Three-state HTTP probe (`httpProbeDevServer`).** Defaults to `10 000 ms`
  (`DEFAULT_DEV_SERVER_PROBE_TIMEOUT_MS`) and distinguishes `answered` (with HTTP status and
  elapsed duration), `silent` (timeout or abort) and `refused` (connection refused) without
  matching error message strings.
- **Silence counted from unanswered probes.** `judgeProbe` starts the silence clock at
  `firstUnansweredAt = askedAt` and resets it on every answer, so duration spent inside
  `walkPage` never counts as silence.
- **Cumulative process-tree CPU share.** `createTreeCpuShareMeter` reads `ps -axo pid=,ppid=,time=`
  for the whole generation tree and tracks per-PID high-water CPU milliseconds across polls,
  clamping exited workers cleanly so a busy dev server (`share >= busyShare`) is spared up to
  `maxSilenceLimitMs`. The measured `cpuShare` travels on `ViteRestartVerdict`, in the restart log
  line and in `DEV_VITE_SILENT.metrics`.
- **Waiting for a core is not a hang.** With 105 processes queueing for 16 cores, one process can count
  on 15 % of a core, and a warming Vite that got 5 % was killed every two minutes as idle. The share is
  therefore judged against what the machine can give (`fairShare`: cores over the one-minute load
  average, at most 1): the tree works while `share >= busyShare * fairShare`. On such a machine the
  ceiling grows as many times as the tree gets less than a whole core, so one that spins on a full core
  still meets `maxSilenceLimitMs`. A tree whose processor time stands still is restarted at
  `silenceLimitMs` under any load. A tree that gets even less than that share is spared while one of its
  processes stands in the run queue (state `R` of the same `ps`, seen in one of the last
  `minUnansweredProbes` looks): it asks for a core and is not given one, while a tree that hangs sleeps.
  A share that could not be read is no evidence, and the tree is
  spared up to the ceiling.
- **Static module graph and stale-module verification.** `walkPage` parses served scripts and disk
  files with `oxc-parser` (`extractStaticImports`, `extractRuntimeExports`,
  `detectStaleModuleExports`). Each `ModuleImportCache` entry stores the verified `diskStamp`
  (`size:mtimeMs`): unchanged disk files reuse `If-None-Match` / `304`, while a changed disk file
  drops `etag` to force a fresh `200` comparison and only records the new `diskStamp` once runtime
  exports match. Special transform queries (any query key other than `t` or `v`) and non-script
  extensions are skipped; TypeScript type-only declarations (`export type`, `interface`, `declare`,
  `export { type X }`, `export type *`, `const enum`), transient parse errors during editing,
  missing files and edits newer than `STALE_MODULE_SETTLE_MS` (2 000 ms) are tolerated. Mismatches
  emit `stale-module` failures counted under `DEV_VITE_PAGE_BROKEN.metrics.staleModule`, and
  anti-loop keys use `${failure.kind}:${failure.path}`. Every Vite replacement clears
  `ModuleImportCache` and resets the tree CPU meter.

- **FSEvents drop reconciliation (`createViteMissedEventsPlugin`).** Because chokidar 3.x discards
  macOS FSEvents carrying `MustScanSubDirs`, `UserDropped` or `KernelDropped`, consumers may attach
  `createViteMissedEventsPlugin()` to their Vite dev config. The plugin listens directly to raw
  FSEvents drop flags (with no polling and no timers), compares disk `mtime` against the load-time
  `mtime` of modules currently held transformed in `server.moduleGraph`, emits `change` on
  `server.watcher` for modified files, and logs each reconciled drop.

## Thin macOS bundle runner and atomic swap

`runDesktopDevBundle` packages a debug binary into `<productName>.app` while preserving rollback
safety:

- Binaries whose basename does not match `stack.binaryName` (such as `cargo test` binaries) execute
  directly in pass-through mode.
- Any running copy of `stack.bundleId` outside the dev bundle path causes an immediate
  `DEV_BUNDLE_FOREIGN_COPY` refusal before anything is stopped.
- `stageBundleBuild` assembles `<app>.staged` while the live app still runs: copies the main
  binary and declared `extraBinaries` with APFS `COPYFILE_FICLONE` fallback
  (`copyFileWithCloneFallback`), writes the optional `.icns` icon, extracts and patches
  `Info.plist` (`segedit`, `plutil`, optional `CFBundleURLTypes` merge from `plistMerge`), signs
  copied `extraBinaries` individually when `signingIdentity !== '-'` (honouring each binary's
  optional `entitlementsPath` and `hardenedRuntime` for `--options runtime`), and signs the staged
  bundle (`codesign`, optional `entitlementsPath`).
- Own bundle processes stop through the restart gate. `swapAppBundle` (`desktop-dev/bundle-swap.ts`)
  moves `<app>` to `<app>.previous`, renames `<app>.staged` into `<app>`, and rolls `.previous` back
  to `<app>` on failure without ever deleting `.previous` while `<app>` is absent. Across the swap it
  runs ordered macOS LaunchServices cleanup and registration via `forgetRegistration` (`lsregister -u`)
  and `registerBundle` (`lsregister -f`) from `stitchkit/service-host/macos` (skipped off Darwin or
  when `isHostLaunchServicesDisabled()` holds): it unregisters any stale `<app>.previous` before
  removing it, unregisters `<app>` before moving it to `.previous`, unregisters `<app>.staged` before
  renaming it into `<app>`, and after commit unregisters and removes `<app>.previous` before
  registering the new `<app>` (or re-registers `<app>` after rolling back `.previous`). LaunchServices
  errors do not abort or roll back the swap; every failed step is collected in
  `launchServicesFailures` (`{ step: 'forget' | 'register', bundlePath, cause }`) and logged by the
  runner via `describeLaunchServicesFailure` (`LaunchServices could not <step> <bundlePath>: <reason>`).
- Before stopping any existing app or invoking LaunchServices, the runner probes the native log
  FIFO with `openLogFifoWriter` (`O_WRONLY | O_NONBLOCK`): when no live reader (owner) is open it
  refuses immediately with `DEV_LOG_FIFO_NO_READER` (`ENXIO`), and it re-verifies reader liveness
  right before `open`. Because the runner holds the FIFO write-only, it never keeps the FIFO
  readable after the owner exits.
- LaunchServices opens `<app>` in the background with `open -g` (routing `--stdout`/`--stderr` to
  the owner's FIFO when present) so restarts do not steal window focus. Because `open --stdout`
  passes a FIFO opened read-write to the launched application on macOS, the application contract is
  to reopen stdout/stderr write-only with `O_NONBLOCK` (falling back to a local log file on
  `EPIPE`/`EAGAIN`) or open `stack.nativeLogEnvVar` write-only itself. The restart seal is lifted
  only after the replacement `APP_PID` is observed running.
- A re-entrant `stopping` guard protects `SIGTERM`/`SIGINT`/`SIGHUP` shutdown; runner shutdown
  decisions (stop entry, restart-gate outcome, `SIGTERM`/`SIGKILL`, `kept`) are written to the
  owner's write-only FIFO while tolerating `EPIPE` on a closed parent stdout/stderr pipe, and a
  detached parent-exit watcher stops `APP_PID` if the runner itself receives `SIGKILL`.

## Readiness, Cargo lock detection and lifecycle control

`createDesktopDevControl` implements `up`, `restart`, `stop`, `status` and `persist` over `launchd`
(`createLaunchdManagerDriver`).

Both `up` and `restart` record pre-restart app PIDs and pass them as `excludeAppPids` to
`waitForDesktopDevReady`, so an old process lingering outside the owner's process group never
produces a false ready result and times out with an explicit diagnostic naming the previous PIDs.
`inspectBuildActivity` distinguishes `idle`, `building` (active `cargo`/`rustc`/`swift*` inside
the owner's process group) and `cargo-lock` (holders of `cargoLockFiles` discovered via `lsof`),
extending the idle deadline and logging explicit status lines for each. `formatDesktopDevStatus`
surfaces the three-state dev-server probe, optional runtime inspection, single-instance socket
listener (canonicalizing the socket's parent directory when `realpath` on a live Unix domain socket
returns `EOPNOTSUPP`/`ENOTSUP` on macOS), running sibling variants, and a `failing:` line from
`diagnoseOwnerFailure` whenever a manager entry exists and is not `online`.
