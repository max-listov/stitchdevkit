---
title: Desktop development supervisor
description: Consumer-agnostic process-group owner, Vite dev-server supervision, thin macOS bundle runner, restart gate and readiness checks.
type: architecture
status: active
created: 2026-12-04
updated: 2026-12-04
---

# Desktop development supervisor

`stitchdevkit/release/desktop-dev` provides a consumer-agnostic supervision primitive for local
desktop development stacks (such as Tauri paired with a Vite dev server under PM2 or `launchd`).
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
- `manager` selects either `pm2` (with parameterized `preservedEnvKeys` and `dumpBackupSuffix`) or
  `launchd` (addressed through the shared `LAUNCHCTL` path).
- `restartGate` holds `sealDirectory` and an optional consumer-supplied `activeWork()` predicate.

## Process-group owner and zombie-safe ownership proof

`startDesktopDevOwner` retires any orphaned previous process group before starting `appCommand`
inside a detached process group of its own, merges child stdout/stderr and the read-write native
log FIFO (`openLogFifo`) into a daily/size-rotating gzip-archived log (`DevLogWriter`), records
supervision facts into `events/dev-<YYYY-MM-DD>.jsonl` (`createDevEventJournal`), watches
declared `lockfiles` (`watchLockfiles` via `statOrNull` + `fileSha256OrNull`), and drains the
group on leader exit (`onDesktopDevLeaderExit`).

`retireDesktopDevGroup` refuses to signal any group unless every live non-zombie member runs
inside the canonicalized `repositoryRoot` (resolved with `realpathSync`). When `lsof` returns no
working directory for a member, `processGone` decides whether the process vanished (`ESRCH`) or
became an unreaped zombie (`Z*` state in `ps`). `processGone` never treats `EPERM` as gone, so a
live foreign-UID process always fails closed with `DEV_GROUP_OWNERSHIP_UNPROVEN`. `groupGone`
checks `ps -axo pid=,pgid=,stat=` for the absence of non-zombie group members on both Linux and
macOS.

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
  `Info.plist` (`segedit`, `plutil`, optional `CFBundleURLTypes` merge from `plistMerge`), and
  signs the staged bundle (`codesign`, optional `entitlementsPath`).
- Own bundle processes stop through the restart gate. `swapAppBundle` moves `<app>` to
  `<app>.previous`, renames `<app>.staged` into `<app>`, and rolls `.previous` back to `<app>` on
  failure without ever deleting `.previous` while `<app>` is absent.
- LaunchServices opens `<app>` (routing `--stdout`/`--stderr` to the owner's FIFO when present).
  The restart seal is lifted only after the replacement `APP_PID` is observed running.
- A re-entrant `stopping` guard protects `SIGTERM`/`SIGINT`/`SIGHUP` shutdown, and a detached
  parent-exit watcher stops `APP_PID` if the runner itself receives `SIGKILL`.

## Readiness, Cargo lock detection and lifecycle control

`createDesktopDevControl` implements `up`, `restart`, `stop`, `status` and `persist` over either
PM2 (`createPm2ManagerDriver`, preserving foreign `dump.pm2` entries and using `pm2JlistCommand`,
`pm2CliEnvironment` and `parsePm2Jlist`/`parsePm2DeleteFailure`) or `launchd`
(`createLaunchdManagerDriver`).

Both `up` and `restart` record pre-restart app PIDs and pass them as `excludeAppPids` to
`waitForDesktopDevReady`, so an old process lingering outside the owner's process group never
produces a false ready result and times out with an explicit diagnostic naming the previous PIDs.
`inspectBuildActivity` distinguishes `idle`, `building` (active `cargo`/`rustc`/`swift*` inside
the owner's process group) and `cargo-lock` (holders of `cargoLockFiles` discovered via `lsof`),
extending the idle deadline and logging explicit status lines for each. `formatDesktopDevStatus`
surfaces the three-state dev-server probe, optional runtime inspection, single-instance socket
listener and running sibling variants.
