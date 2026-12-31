---
title: Updating DevKit with one command
description: Operator commands, the declared delivery source and the verified installation of the node's signed surface.
status: active
created: 2026-10-02 21:27 +07:00
updated: 2026-12-30 16:18 +04:00
type: architecture
---

# Updating DevKit

`devkit update` updates the machine's installed surface: `apps`, node commands and DevKit's own
resident services. Project dependencies and applications are updated by their release tooling;
this command does not change package.json, a lockfile or application processes.

## Ordinary commands

```bash
devkit update
devkit update --check
devkit status
devkit --help
```

`update` fetches the release, verifies its signature, prepares and installs the chosen generation,
then verifies the executable actually installed, the node plane and the declared resident.
A repeated call for the current version runs the verification without compiling and without
restarting services. `--check` verifies the source and the installed version without changing the
active generation, the durable replica or the binding. `status` reads the local state without
downloading a release.

`devkit` without a command opens the applications of the node, `devkit apps`: the live view in a
terminal, the list elsewhere. Flags without a command go to it as well (`devkit --json` is
`devkit apps --json`); `--help` and `--version` stay `devkit`'s own (`withDefaultCommand`,
`release/src/cli/dispatch.ts`). The state of the installation is `devkit status`.

In an interactive terminal stderr shows the current stage and the measured time. The summary on
stdout contains the version and the verification result. Percentages are not drawn unless the
source reports a measured total size. Redirected output, `TERM=dumb` and `NO_COLOR` give plain
lines without terminal control codes. Help/version work without an installed node profile.

## The source is configured once

The signature is verified by the machine's active DevKit binding. A separate field
`HostAppsProfile.surfaceUpdateSource` declares where the bytes are delivered from. Delivery does
not assign a new trust key and gives the carrier no authority to sign a release.

For signed public GitHub Releases (`SHA256SUMS` + Ed25519 `SHA256SUMS.sig`, verified with the embedded release key, an explicit `--public-key` file, or an offline `--root-public-key` file for `release-keys.json` rotation — without requiring an `origin-profile.json`):

```bash
devkit source --github-releases max-listov/stitchdevkit
devkit source --github-releases max-listov/stitchdevkit --root-public-key /etc/stitchdevkit/root-public.pem
```

Enable `--root-public-key` only after updating the node and strict profile readers to a release
that accepts `rootPublicKeyFile`. Pull-only status observation (`devkit status --json`,
`node-update-status/v1`) surfaces the verified key-ring state (`keyRing` / `keyRingFailure`) and any
active tree dev build (`devBuild` / `devBuildFailure`) without introducing an outbound push channel
to external control planes.

For a signed store served as static files over HTTPS:

```bash
devkit source --url https://releases.example/stitchdevkit
```

The node fetches the release itself from one place; the publishing machine needs no access to the
node. Trust is the same node key: the channel and the manifest are verified by signature as soon as
they arrive, only the objects of the chosen release are fetched, and the frozen copy is read by the
same verifying reader before installation. The transport adds nothing to trust, so plain HTTP is
accepted only from a loopback mirror; the URL carries no credentials, query or fragment.

For an accessible local signed store:

```bash
devkit source --local /absolute/path/to/signed-store
```

For SSH, an alias declared by the operator and an absolute path:

```bash
devkit source --ssh-host release-source --ssh-root /absolute/path/to/signed-store
```

The alias uses the existing SSH config, with DevKit's own options over it: no agent, X11 or port
forwarding, DevKit's own connection master and `BatchMode` (`managed-deployment.md`, «How DevKit enters a
host over ssh»). The command offers no arbitrary shell, does not change
Wire policy and does not derive the host from the text of a replica receipt. `devkit source`
without parameters shows the declaration. A missing source returns `incomplete-source` pointing to
`devkit source --help`; a missing trust binding returns `unbound`.

The profile can bound delivery with `timeoutMs` (up to 900000) and `maxBytes` (up to 4 GiB).
HTTP and SSH delivery bound time and size and copy the chosen manifest, channel chain and objects,
not the whole history. Local delivery also verifies signatures and the byte budget. Temporary files
belong to one operation and are removed after it completes.

An existing installed updater can obtain a release that adds `devkit` through its ordinary
pull. After that first fetch the operator declares the delivery source and uses `devkit update`.
The technical `node-surface-update` and the scheduler use the same update owner; their protocol
responses stay machine-readable. The names of installed commands belong to the installer: a foreign
`devkit` executable is not overwritten.

## Supervisor words in the node profile

The node profile names the supervisor with the words `systemd` and `pm2`; any other word is a refusal of the profile schema.

The machine that releases DevKit itself runs the gates of the new tree against its own node profile, and its
installer of the new version appears only after publication. So before a release that changes the words
or another strictly read field of the profile, the owner of that machine rewrites `mode` and `adapters`
in the profile by hand once (the former file stays as a copy beside it): the installed previous release reads the new words
if it already accepts them. Other nodes receive the rename through installation.

What a person decides about the node lies beside the profile in `settings.json`
([node-settings.md](./node-settings.md)), because the profile is read strictly by every engine of every project
on the node, and a field the previous engine does not know would stop everyone's releases.

## Automatic machine update

The installer installs the schedule regardless of the chosen workload manager. It is a clock because nobody can tell
a node of a release: the authority is a page of GitHub, which announces nothing to a machine. On Linux it is
`stitchdevkit-apps-update.timer` and `stitchdevkit-apps-update.service`: a check after boot and every
15 minutes with a randomized delay of up to 5 minutes, and in `ExecStartPost` the service runs
`node-dev-stand sweep` and `node-abandoned-runs` from the directory of the node's installed commands (`binRoot`),
each with the `-` prefix so that its failure does not turn the update red. The unit's bounds:
- `TimeoutStartSec=5280` — above the longest apply the operation deadline admits, plus the
  `ExecStartPost` steps;
- `KillMode=mixed` — stopping the unit signals only the updater, which asks the installer to
  cancel and waits for it; only what remains after the updater exits is killed;
- `TimeoutStopSec=1200` — covers the budget of an installer already running and the work after it.

Both bounds are unit constants: the unit module cannot import the step budgets, because the
installer that renders it is imported by the steps themselves. `node-update-operation-budget.test.ts`
keeps them above the sum of the budgets from `node/update/operation-budget.ts`.
On macOS it is the
user LaunchAgent `~/Library/LaunchAgents/com.stitchdevkit.surface-update.plist`,
loaded into `gui/<uid>`. Both user LaunchAgents on macOS (`surface-update` and
`runtime-owner`) start the wrapper
`~/.local/libexec/StitchDevKit Service.app/Contents/MacOS/stitchdevkit-launcher`
(signed with `Developer ID Application` without ad-hoc, with `LSBackgroundOnly: true`,
`NSLocalNetworkUsageDescription`, a `getppid() != 1` guard and preservation of the multi-call `argv[0]`),
which calls `apps/launchers/node-update` (`update --json`) at minutes 0, 15, 30 and 45 of every
hour, or `node-read-service` for the resident service. No additional permanently running
updater process is needed.

### The signed bundle

The bundle has no window, so it stands at `~/.local/libexec/StitchDevKit Service.app`, outside the folders
whose apps macOS lists. `hostAppsPlatformPaths({ platform: 'darwin' })` from `stitchdevkit/release` gives
the path as `bundlePath` and its launcher as `bundleExecutable`; nothing else should spell it.

It is built in `~/Library/Caches/com.stitchdevkit.agent/install.noindex`, verified and swapped with the
installed one in one operation. What happens to it next:

| Outcome | What remains |
|---|---|
| Verification and Launch Services registration passed | The new bundle is in place; the previous one and all old staging directories are removed. A failure of this cleanup does not roll the installation back: the next installation removes the directory |
| Verification or registration refused | The previous bundle is put back in place, staging is removed, the reason for the refusal goes to the operator |
| Both verification and restoring the previous bundle failed | The refusal `bundle-rollback-failed` names the first reason and the staging directory that holds the bundle that worked; the next completed installation removes it |

Projects on one Mac keep their own DevKit versions and share this one bundle: the installer and
`devkit process` / `devkit dev` of each of them ensure it. Its `CFBundleVersion`
(`DEVKIT_BUNDLE_VERSION`) decides between them. A verified bundle of a later version stays, an earlier
one is replaced, and one of the same version is replaced when its contents differ
(`DevkitBundleSpecDigest`). Every change of the launcher, the icon or `Info.plist` raises the version.
DevKit releases that install bundle `1.0.0` know no version and compare `DevkitBundleDigest`, so
later bundles repeat the digest of `1.0.0` under that key and those releases leave them in place.

A replaced bundle is a new file at the same path. A job started before keeps the deleted one open, and
macOS then finds no program responsible for it, which is where permissions are looked up. The installation
names every running development job of that kind, and `status` shows it as `EARLIER-DEFINITION`, until it is
started again. It does not restart them: an update may come at any quarter of an hour, and only the project
knows whether its job is in the middle of a recording or needs two minutes to build. The file is compared
by its inode (`runsFromReplacedLauncher`). The bundle changes only with `DEVKIT_BUNDLE_VERSION`, or when a
release replaces a build from a working tree.

#### Moving out of `~/Applications`

DevKit 0.329 and earlier kept the bundle at `~/Applications/StitchDevKit.app`. An installation (`devkit
apps-install`, also the one an update runs) puts it at its present place and moves the node's two
LaunchAgents with it. When the node is proven, the jobs of `devkit process` and `devkit dev` follow in one
operation (`moveLaunchdJobs`):

- every plist is planned before one is written; only the launcher's path in it changes;
- a running job is loaded again and has to run, a stopped or disabled one stays so;
- when one does not come back, every job already moved is put back to its previous plist and started, and
  the installation says which job it was. The node itself stays installed.

Three kinds of jobs wait, each named with its reason: one of a project whose own DevKit is older than
0.330.0 and would refuse the new place, a one-shot job, which would run a second time, and a scheduled job
whose run is under way. Starting the job or its stand again with a current DevKit moves it.

`~/Applications/StitchDevKit.app` is removed, with its Launch Services record, when no plist names it and
launchd holds no job registered with it. The installation asks, and so does each start of a job. The job
that runs an update cannot load itself again, so after an update by schedule the app goes at the first
start or installation after the next login. A project that still runs an older DevKit installs the app
again when it starts a job.

The icon has two approved pictures, kept in `macos-bundle/app-icon/`: `release/`, and `tree/`, which says
DEV. A package packed from a working tree carries the second, a released one the first, and `Info.plist`
names which (`DevkitBundleBuild`). Both are the same bundle version. The installation of the node decides
which stands; a project whose DevKit is of the other kind leaves it alone.
Packing makes `AppIcon.icns` of them and puts its bytes into the packed module
(`src/package-app-icon.ts`), because the bundle is also built from a compiled binary, where no file
of the package exists.

The signing identity is given by the certificate name (`Developer ID Application: … (<TeamID>)`) or a
SHA-1 fingerprint. The name is compared with the signature's `Authority`. The fingerprint is compared
with the certificate the bundle is signed with: it is extracted from the signature
(`codesign -d --extract-certificates`) and hashed, because two certificates of one team share one
name. A change of identity on an installed bundle triggers re-signing without `--force-bundle`.

Before the replacement's `bootstrap` the installer waits until launchd releases the previous job.
Released is one answer: `launchctl print` says the domain holds no such service. A query that
failed for any other reason does not count as a release.

launchd appends the job's output to `logs/node-update.log` under the surface directory and removes
nothing from it by itself. `devkit update` holds the limit (`node/update/scheduled-log.ts`): before
its work a log larger than 1 MiB is cut to its last 256 KiB of whole lines, in the same file,
because launchd opened it before the job started and writes through that descriptor. At four
result lines an hour this is several weeks of run history. In `apply` mode on macOS, the same
preflight delegates to `rotateLaunchdProcessLogs` (`supervisor/launchd-log-rotation.ts`, which
`boundNodeUpdateLog` also shares) to rotate `logs/process/*.log` in place (16 MiB limit, 256 KiB
retained tail, up to 3 backups) even when updates are held or unbound, reporting any per-file error
via `onError` without failing the update.

The Mac job starts after the user logs in, at the nearest calendar interval. If an interval is
missed during sleep, launchd coalesces the missed events into one run after wake. A Mac that was
switched off updates after the next login and a matching interval. This is the behaviour of a
calendar trigger described in [Apple Scheduling Timed Jobs](https://developer.apple.com/library/archive/documentation/MacOSX/Conceptual/BPSystemStartup/Chapters/ScheduledJobs.html).

The schedule uses the declared source from the same node profile as the manual command. A Mac
needs an already working SSH alias/key/known_hosts, Bun and rsync. The LaunchAgent sets `HOME` and
a restricted PATH: the installed bin root, `~/.bun/bin`, Homebrew and the system directories.
Shell startup files and an interactive terminal are not used; both SSH stages run with
`BatchMode=yes` and a bounded connect/transfer timeout. A source without headless authentication
gets an explicit refusal, then a new attempt at the next interval.

One first update installs this feature on an existing Mac. After it, new signed
versions arrive on schedule. The declared source and the DevKit binding are kept across
installations. `devkit hold "reason"` pauses manual and automatic installations;
`devkit resume` allows the next attempt. Hold does not disable the job and does not require a reinstall.

A reinstallation keeps the loaded updater job: `bootout` or `kickstart -k` during
self-update would cut off the current installation. The job uses the stable `devkit` link,
so the next run gets the new generation. The exact plist, program and arguments
are verified before the registration is accepted. A foreign, modified, symlinked or
other-user-writable plist is not overwritten; a loaded label without its own declaration is not adopted.
When the candidate is refused, the installer restores the previous surface files and ownership declaration;
a job created for the first time is unloaded, a previously loaded job is kept.
If the native manager is unavailable during rollback, the transaction still tries the
remaining independent rollback actions and restores every saved file. After these
attempts it returns the aggregate error `resident-install-rollback-incomplete` with the reasons.
Restored files do not prove that the job was unloaded; such a partial refusal does not count as a successful
rollback. The resident reader is not started over a partially restored set of files.

Checking the local state:

```bash
devkit status
devkit status --json
```

`devkit status --brief --json` is for a program that installs products: one line and exit code 0 in every
state, without the network and without sign-in. It holds `tool`, `version`, `daemonVersion`, `configured`,
`daemonState` (`running`, `stopped`, `unconfigured`), `update` (`null` or the version updates are held at with
the reason), `build` (`{ kind: 'release' | 'development' }`, where a working-tree or dev-delivered build is
`development` regardless of version), and an optional plain-sentence `problem` when a local profile or state
file is damaged or unreadable — without file paths or raw error text (`node/update/brief-status.ts`,
[installable-release.md](./installable-release.md)). DevKit has no remote server profiles or MCP server of its
own, so `servers` and `mcp` are omitted. `devkit status` names the full diagnostic details.

Every install and update puts the installed `devkit` into the list of programs that StitchMux reads,
`~/.config/stitchmux/programs/devkit.json` (`node/update/program-registration.ts`). A node install writes it
itself; `install.sh` does it with `devkit apps-install --register-program`.

- The folder is made when it is not there: StitchMux may be installed later and finds `devkit` in it.
- A machine may hold both the command of the node (`/usr/local/bin/devkit`) and one of a person
  (`~/.local/bin/devkit`). The list names the node's while that file exists.
- A list that cannot be written is a warning on stderr with exit code 0. `install.sh` would answer any other
  code by bringing the previous version back.
- `devkit` run from source never writes the file.

The earlier `install.sh` put its command into `~/.local/bin/devkit` of the account. A login shell looks
there before `/usr/local/bin`, so on a node it went on answering with the version it was installed with.
Every installation of a node (`devkit apps-install`, `devkit update`, a dev delivery) removes that
command once its own is committed, and says so on stderr. It knows the command by the mark and the start
line that installer wrote. The files under `~/.local/share/stitchdevkit/package` stay: delete them by
hand. A link or any other program under the name is left alone.

`devkit status` prints one headline saying what runs here (a signed release, a dev build of a
version, updates paused), then one aligned field per question, in words rather than state names
(`node/update/status-presentation.ts`):

```text
● DevKit 0.312.1 · dev build of 0.312.1
  Services   installed and verified
  Newest     not checked yet: status reads nothing from the network
             → devkit update --check
  Source     signed GitHub Releases of <owner>/stitchdevkit
  Updates    paused while a dev build runs here
             → bun run dev:restore   (in the DevKit checkout: back to the signed release)
  Schedule   every 15m · next 09:46 UTC+4, in 4m, and passes while updates are paused
  Last run   none recorded
  Dev build  0.312.1-dev.36ff2cda28cd from working-tree · installed 00:28 UTC+4, 9h 13m ago · signed release before it: 0.312.0
```

A field that asks for an action carries the command under it. Times are read on this machine's
clock with its offset and how far they are from now. `--json` is unchanged.

`automaticUpdates` contains manager, unit, intervalSeconds, optional `nextRunAt` (the next calendar
slot on macOS via `scheduler-schedule.ts`, or on Linux from `systemctl list-timers <timer>
--output=json` with fallback to `systemctl show --property=NextElapseUSecRealtime --value
--timestamp=utc` when active; `null` otherwise) and the observed status: `scheduled`, `inactive`,
`missing`, `projected`, `conflict` or `unavailable`. `scheduled` means a loaded job on a Mac or an
enabled/active timer on Linux; a successful last update is confirmed separately by
`lastUpdate.selfVerification` and `proof`.
In release rollout reports (`describeNodeReleaseRollout` in `node/update/presentation.ts` and
`scripts/status-surface.ts`), a lagging node with `automaticUpdates.status === 'scheduled'`, an
update source and no hold is reported as `will update itself at <time>` rather than as a node that
cannot be updated. A plist under a staged root gives `projected`, not a confirmation of native
activation. Local freshness is compared with the authority already received and does not by itself
prove that the remote source is reachable now.

Short installer step bounds (`reader-catalog-check.ts`, `node/update/launchd.ts`,
`host-apps/macos-bundle/{codesign,bundle,launcher}.ts`, `host-apps/install/resident-reader.ts`) scale
with host load via `node/update/load-budget.ts` (`sampleNodeLoad`, `loadAdjustedTimeoutMs`, up to 4×
within each step's cap) while keeping idle hosts at their base bounds. When candidate installation
still ends in a transient timeout under high host load (`loadPerCpu >= 1`), `applyCandidateWithLoadRetry`
(`node/update/load-retry.ts`) records the intermediate attempt in `node-update-failures/` with its
measured `host-load:` line (`reason=node-load`), re-checks holds and retries up to three attempts
inside the same 15-minute timer window (`NODE_UPDATE_LOAD_RETRY_WINDOW_MS`); if recovery succeeds,
the `updated` detail notes the attempt count and measured load, and if the window or attempts are
exhausted, the terminal refusal reports `node-update-candidate-install-failed: timeout-under-load`.

The final result is in the node state `node-update.json`, and the detailed reason for each
refusal of a check or an apply is a separate file in `node-update-failures/` under the state root
(`node/update/failure-records.ts`): `<time>.<stage>.<operation>.log`, whose first line is the time,
the stage, the operation, the "from" and "to" versions, followed by the measured `host-load:` line
(when sampled) and the reason. The record is the same
whoever began the attempt: the timer, the operator or the releasing machine. The last 16 refusals of
each stage are kept, and they are counted per stage: the background self-verification runs four times an hour,
an installation several times a week, and one shared file that every refusal replaced lost the reason for an
installation refusal within hours. A node of a version before 0.266.1 writes one `node-update-failure.log`. Unavailability of the network, the source, the runtime or the signature does not turn into `current` and does not change the
active generation. The manual call and the job use one `node-update` lock, so they do not run
two installations at once.

Native launchd, the user's SSH environment and wake are verified on a real Mac during
rollout. Linux-hosted installer/controller fixtures confirm the contract and rollback,
but are not native macOS acceptance.

## Publishing and starting the candidate

The installation first prepares the unit/plist, then publishes capabilities, the surface, service
declarations, unit ownership and the node plane. Only after that does it start the new resident and
activate a scheduler that was not loaded before. The new process's first snapshot therefore sees the
manifest of its own generation. The verification of executable/PID, plane/freshness and resident generation
stays strict; mixed versions are not fixed by re-reading until a chance success.

The installation waits for the started resident's answer on its socket while the process the
service manager named is alive, within 30 s (`host-apps/install/resident-reader.ts`). A slow start
is told apart from a broken candidate by the process, not by the clock: no process means an immediate refusal
(`resident-reader-exited`; a service manager restarting a crashed resident looks the same, it has a different
pid); a live process that did not answer within the window is `resident-reader-not-ready`. Both codes reach the
releasing machine as the refinement of `node-update-candidate-install-failed`. The previous wait was
exactly 5 s: on one node the resident came up in 2.0 s on an idle machine and in 5.6–6.3 s on a busy one, and
a sound candidate was rolled back 110 ms after it began answering.

Native scheduler ownership is verified before the plist is created and again before activation, with
the original proof of whether the file existed. A prepared file does not permit adopting a
foreign job that is already loaded.

When the installation is cancelled, the new service registrations first restore the original bytes,
mode and uid/gid of the canonical Wire config, in reverse order. A symlink stays a symlink. If another
writer changed the bytes, attributes or alias target, the restoration refuses before changing the
related owned files and before restarting the previous resident. Such a conflict preserves the foreign
change and returns a recovery error; it does not count as a successful rollback.

## Hold and errors

```bash
devkit hold "inspecting the node state"
devkit resume
```

The reason an operation stops is a `NodeUpdateRefusal` with a `code` from a closed list
(`packages/sdk/release/src/node/update/refusal.ts`: `held-before-switch`, `ssh-authentication`,
`source-verification`, `transfer-budget-exceeded`, `candidate-version-mismatch` and the rest).
Logic branches on `code` and on the type (`NodeUpdateCancelled`, `NodeUpdateInstallFailed`,
`NodeUpdateCandidateProofFailed` are subtypes), not on text. The result's `detail` field is derived from the
code: `node-update-<code>`, and for a refusal with a machine refinement (`source-verification`,
`replica-refused`) it is `node-update-<code>: <status>`. A refusal to install the candidate is refined by the code of the
error the installer ended on: `node-update-candidate-install-failed: enospc`. The installer itself
names the code in the last line of its diagnostics
(`node-surface-install-failure-code: <code>`, `install-terminal.ts`): the innermost along the
`cause` chain (for an `AggregateError`, by its first member), and only a `CodedError` code of this package or the code of a
system error with a `syscall`, in lower case. A refusal with a machine refinement is named with it
(`candidate-read-failed-exit-1-resident-unavailable`), as long as both fit in 64 characters. The updater reads that one line; the rest of the
diagnostics, which also receives the output of child commands, is not parsed. An installer of the previous version
does not print the line, and the answer stays without a refinement. A refusal with operator prose (`note`) and any
error the package did not name (an OS error, a dependency error) give no text outward:
`detail` is `node update failed during <stage>`, the full reason goes to `onError`, into the
refusal record and stays the `cause`. A self-verification command that did not finish in time (30 s per read of `exports`, `--version` and
`list`) is a named step refusal:
`node-update-candidate-export-mismatch: exports-read-timeout`,
`node-update-candidate-version-mismatch: version-read-timeout` or
`node-update-candidate-read-failed: snapshot-read-timeout`; the refusal record names the command itself and
its deadline, and an installer that ended on such a refusal reports the step with its code, not the word `timeout`.
When that timeout happens while checking an already-installed generation without running `install`, `runNodeUpdate`
reports `status: 'unavailable'` with `selfVerification: 'not-run'` and keeps the exact timeout detail and failure
record, distinguishing a saturated host from a broken generation; a wrong answer or any timeout after `install`
remains `failed`.
A resident that did not answer the last probe on its socket, or answered with the wrong process, is
`node-update-resident-reader-unproved`; a service manager that could not be asked about the resident's
job is `node-update-resident-owner-unavailable`. Self-verification asks a silent resident
once a second for 30 s before calling it silent: on a busy machine
the resident answers late, not never. An update that finds the resident silent on the current version
installs the same release again, as with a replaced runtime: the installer starts the resident again and
proves it, and rolls back a candidate whose resident is silent even then. `--check` changes nothing
and answers `node-update-resident-reader-unproved`. The parsing of ssh and rsync stderr is one module,
`foreign-text/ssh.ts`: it tells apart a key refusal, a host key refusal, an unreachable host and a missing
path on the source; everything else is `source-read-failed` or `source-transfer-failed`.

The quiescence of the previous generation is checked before the switch (`node/update/previous-writers.ts`,
`node/update/process-table.ts`): processes with an executable or an argument in the directory of any
generation of the library root except the one being installed (by path: a directory already removed from disk also
counts). The updater, its parents and the main process of the resident read service do not count, and neither does a
run in the node's queue with everything it started, whether it holds a place or stands in line
(`node/update/node-runs.ts`, [why](./node-control-plane.md#runs-pass-the-switch)). The check runs before the candidate is built and again right before the
switch, waiting up to 60 seconds; a live process after the deadline is `node-update-previous-writers-alive:
pids-<pid>-…` (all pids with their command line are in the refusal record), an unreadable process
table (the process directory, or the cmdline/status/cgroup of a listed process) is
`node-update-previous-writers-unmeasurable`. A closed `exe` of a foreign process (an updater not running as root)
does not make the table unreadable: the process is judged by its cmdline. On macOS the table is `ps`, the path from
`comm` is resolved with `realpath`; a path through a directory the updater cannot traverse
(`EACCES`/`EPERM`, which is how Apple starts system XPC helpers) is compared in the form
`ps` gave it, against the library root in its recorded and its resolved form. The boundary is the same as for a
closed `exe` on Linux: a generation process started through a symlink from a directory closed to the updater
is not recognized; the node starts its generations from its own root. Any other `realpath`
error is still an unreadable table. Arguments on macOS are a second listing, `ps -o pid=,args=`:
`ps` gives them as one space-separated line, and the library root path on macOS itself contains spaces
(`Application Support`), so the line is not split. An argument counts as a generation path where the root
begins the line or follows a space; the generation is the segment after the root up to `/` or a space.
The judgement leans towards a writer: an argument whose text merely contains ` <root>/<version>` also
counts. A process that appeared between the two listings is judged by its executable; the next poll
sees both lines. Both refusals happen before the switch;
a repeated run after the process exits passes. The basis and the boundary are in
[node-control-plane.md](node-control-plane.md), "One lock primitive".

Hold persists on disk and is checked again before the switch. The updater does not lift it
by itself.

### Deadline, signal and installer

The whole operation is bounded by a shared deadline (`node/update/operation-deadline.ts`). It is derived from the
sum of the step budgets in `node/update/operation-budget.ts`, not set beside them:

| Mode | What it includes | Total |
|---|---|---|
| `check` | delivery, 5 min for local steps without a bound of their own, one self-verification (162 s from its steps) | 702 s |
| `apply` | everything in `check`, waiting for the previous generation, compile 15 min, install 15 min, self-verification of the installed generation | 2,791.5 s |

The declared `source.timeoutMs` replaces the default transport bound (240 s).
An operation whose steps hold their own bounds does not reach the deadline; the deadline catches a step without
a bound of its own that stopped answering.

The deadline or `SIGINT`/`SIGTERM` before `install` begins first aborts the internal `AbortSignal` and gives
5 seconds for child commands and scratch to wind down cooperatively. If the step did not finish within that
window, the operation stops waiting for it: it removes the scratch handlers (`disarm`), writes the refusal,
releases `node-update.lock` and explicitly exits the process after a bounded flush of stdout/stderr.
The refusal is `node-update-operation-timeout` with the status `failed` and the current stage on the deadline, or
`cancelled` with code 130 on a signal.

Nothing abandons the operation while `install` runs. The deadline and the signal only ask the installer
to cancel through `cancellation.json`: before the switch it honours the request, during the switch it
ignores it. The operation waits for its answer while holding the lock. The only bound here is the own
budget of `apps-install` (`NODE_UPDATE_INSTALL_TIMEOUT_MS`, 15 min).

The installer's answer after the deadline is reported as it is:
- the switch went through: `updated`;
- a rollback: its refusal;
- a cancellation before the switch: `node-update-operation-timeout` at the `install` stage.

If the deadline expired during `install`, the work after the installer is given the self-verification budget and
the same 5 seconds. A signal after `install` began does not abandon the operation at all.

The steps after the operation ends are bounded at 10 s each (`withinNodeUpdateTailStep`):
- removing abandoned scratch;
- writing the refusal;
- reading the installed version;
- the `node-update.json` receipt.

A hung file system does not hold the lock through them. A step that exceeds its budget gets the refusal
`node-update-tail-step-timeout: <step>`, and the receipt in that case gives
`terminal-receipt-write-failed`. A cancellation that arrives while queued behind a busy lock returns
`cancelled` and writes nothing to `node-update-failures/`.

A repeated `SIGINT`/`SIGTERM` removes both handlers and resends the signal to the process itself.
Losing the progress stream closes the renderer and requests the same cooperative cancellation.

The installer verifies the new compiled executable and its own resident generation before the commit and
before removing the previous one. On a refusal it restores the commands, the profile, the units and the plane/capability/surface
records. An inventory warning of a single application stays a warning; a refusal of a service of
DevKit itself does not count as a successful update. A process being `running` does not prove application
health. A physical SIGKILL or a power loss requires the ordinary transaction recovery.

The operation pins the exact signed revision/digest. If the source changed after preflight,
copying refuses before the new head is published. A release that appeared after the plan was accepted
can be shown as the next available one: its artifacts are not mixed with the accepted generation.
A head of an older version or revision is not installed.

An interrupted delivery does not damage the previously published head: future append-only revisions
do not become authority until the head is switched. An already observed signed revision and the replica
receipt keep the antirollback boundary, including a revoked release. Reading the receipt has three states:
`absent` (no file: the root is the source or was not replicated and has no receipt floor),
`ok` and `unavailable` (the file exists but is unreadable, damaged or fails the schema). `unavailable`
refuses with a cause and is never read as `absent`: otherwise the revision floor would silently drop exactly
when its carrier is damaged.

The delivery source may be read-only. The replica carries and verifies the signed
revocation of the chosen release and reads it again at the publication boundary. The guarantee covers the
authority and revocation state observed at the final capture; a later revocation arrives with the
next delivery. This is not global atomicity of two file systems. A known revoked
release is not installed; the next delivery carries the revocation even with an unchanged channel head.

## What an update guarantees about the state on disk

After `devkit update` the node is either on the new generation in full or on the previous one unchanged.
The update reads state written by the previous release as follows:

| State | What the update does |
|---|---|
| A `host-apps-profile/v1` profile that the candidate's schema does not read (a removed key, such as `observationEpochs`, or any unknown one) | The candidate's installer reads the profile with the new schema before compiling and before the switch and refuses: `host-apps-installed-profile-unreadable: <file>: <reason>`, for a removed key with its name and the edit. The profile belongs to the operator, so a key is not silently dropped and an unknown one is not tolerated. The node does not change; after the profile is edited the next `devkit update` passes |
| A disk reservation claim of schema 2 | Not read: the refusal `release-disk-claim-unreadable` with the file name. Only release suites older than 0.201.0 write the claim |
| A release observation `index.json` with removed keys (`closure`, `closureRetainedFrom`) | The reader drops unknown keys and reports them in `notice.unknownKeys`; a wrong value of a known field stays an error |
| A lock file of the former lock with an owner token | Holds nothing: the lock is a kernel `flock` on a descriptor. A directory or a symlink at the lock path refuses with `kernel-file-lock-path-not-regular` and the path. A process of the previous release that still holds the same path with a token lock is not excluded by the new lock: see "The lock change window" |
| `.devkit/update-authority.json` (`consumer-update-authority/v1`) and v1 `*.admission.json` in owner state | The receipt in the consumer root is neither read nor written; the admission of a dead run is removed together with its lease. They carry no trust: admission verifies only the v2 signature from the live lease |
| A `consumer-updates/controller.json` record whose `workerExecutableDigest` differs from the digest of the working runtime (Bun was replaced on the machine) | The state is `stale`, not a node refusal: `devkit status` shows that the controller is stale, `devkit consumer-update` refuses with `independently installed worker runtime refused`, both digests and the command `devkit update`. `devkit update` on a current version installs the release again, and the node's installer records the digest. Only the installer writes the record, so a substituted `devkit` executable stays a refusal; an up-to-date record does not reinstall the version |
| Links of commands absent from the new release (`devkit-observation-epochs`, `node-observation-epochs-read`) | Removed in the same transaction as the switch; foreign links and links not pointing at the multicall stay |

The update does not remove what the removed epoch module installed: the units
`observation-<24 hex>.service` and `.timer`, the `observation-epoch-bindings/` directory in the applications'
state root, the binding file and the executor's data. This is the operator's work **before** the update, together with the
`observationEpochs` key in the profile; without it the update stops at the refusal above.

## A build somebody still runs from

An installation removes older builds of the node except those a process runs from. A run that waits in the
queue was started by the build of that moment and may begin a day and several updates later. The answer comes
from the open files of the processes, not from the words of their command lines. A machine that cannot say who
runs keeps the build; the next installation asks again.

## The lock change window

The current generation takes `locks/<name>.lock` as a kernel `flock`; a generation before 0.201.0 took it as a token lock
(creation with `O_EXCL`, reclaim by a dead pid, `unlink` on release). During an update,
processes of the generation being replaced (deploy, `apps` commands, the resident reader) may still be alive, and then the two
mechanisms work on one path and do not exclude each other: `flock` does not see a live token holder,
and a reclaim or release by the previous process may remove a file the new holder has already locked.
`devkit update` holds only its own `node-update` lock and neither measures nor waits for the writers of
the generation being replaced, so there is no guarantee of mutual exclusion between old and new writers
in this window. The window ends with the last process of the previous generation. An operator who needs
the guarantee waits for deploys and other writer commands of the node to finish before `devkit update`.

## The order of updating the node and consumers

The consumer update admission receipt is issued by the release installed on the node and read by the updater from the
consumer's target suite. The receipt schema is `consumer-update-authority/v2`;
there is no reader of another schema, and the worker refuses: `Consumer update authority schema refused: the
node issued <schema>, this updater reads <schema>. Update the node surface first, then consumers; a
downgrade needs the node on the same or an older suite as the target.` Hence the order:

1. Update the node (`devkit update`) to the suite the consumer is being updated to.
2. Only then update consumers.

A node that issues a receipt of another schema does not lead a consumer to a suite with this reader. A consumer rollback
(`--allow-downgrade`) requires a node of the same or an older suite.

## Automation and library

```bash
devkit update --json
devkit update --check --json
devkit status --json
```

stdout carries one final `node-update/v1`; progress and ANSI are off. The result separates
`fromVersion`, the accepted `target`, the observed `available`, `observedVersion`, `proof` and
`selfVerification`. Exit codes: 0 — verified updated/current/available; 1 — refusal or error;
2 — CLI grammar error; a schema-validation refusal uses 1, as the shared StitchKit invoker does;
3 — held; 4 — `busy` (the node is busy with another update); 130 — cancellation before the switch.

A `busy` result carries `busyHolder` with `pid` and `acquiredAt` when the `kernel-flock` trace in
`node-update.lock` was written by a live process of this host. That is the last process to take the lock, not a
proven holder: a read-only holder writes no trace. A trace of another host, without a host or of a
dead pid names nobody.

The publisher reports the node as busy for the whole deadline only if the last call ended with a
`busy` answer or got less than the node lock wait (10 s) plus 5 s. Otherwise the refusal says that after
N `busy` answers the node accepted the update and did not finish it within the rest of the deadline.

The commands and the timer use one service and shared admission. `NodeUpdateRequest`, `NodeUpdateResult`,
`NodeUpdateEvent`, delivery and proof have Zod schemas in the internal `node-update-*` modules; the package does not
publish them: the node is updated by `devkit update` and the timer, and there is no embeddable call. The CLI
uses the public StitchKit parser/invoker primitives; presentation does not re-parse the JSON stdout.
An isolated `targetRoot`/`homeDirectory` is passed down to the installer child.

## DEV preview

In a checkout a developer builds a separate preview surface:

```bash
bun run preview:node --output /absolute/path/to/preview --bin /absolute/path/to/preview-bin
apps-dev
devkit dev status
devkit dev update --check
```

The preview consists of a real compiled multicall and shows an unpublished review tree mark.
It does not switch the installed generation and does not start its services. Read commands read the
real node. Action commands act through the ordinary owner and have the same authority as
the installed CLI. A Linux PTY and isolated fixtures are not native Darwin acceptance.

If the previously installed generation does not yet declare a delivery source, preview `--check`
returns `incomplete-source` with an instruction. A new field must not be added to the profile of an old strict
resident: first install the new suite the ordinary way, then run `devkit source`
once. The full update path is verified separately on a signed disposable origin and
compiled candidate/resident in an isolated node root.
