---
title: Migrating from PM2 to systemd
description: Complete generic step-by-step migration plan for moving single-process, multi-role, zero-downtime and shared development workloads from PM2 to systemd without degradation.
type: architecture
status: active
created: 2026-12-07 11:00 +04:00
updated: 2026-12-09 19:54 +04:00
---

# Migrating from PM2 to systemd

This guide is the complete, self-contained one-time migration plan for moving Linux production
applications and shared development stands from legacy PM2 setups to native `systemd`.
PM2 supervision, observation, and adapter APIs (as well as any public `TargetBindingHandoff` factory)
are absent from StitchDevKit; traffic switching is wired internally in `createSystemdSupervisor`
through the node's `devkit-switch`, and only two minimal migration bridges remain for upgrading live
hosts:

- **One-way predecessor handoff** (`supervisor-handoff.ts`): when a `systemd` release replaces a
  retained manifest carrying legacy PM2 targets, DevKit executes `pm2 delete` + `pm2 save` once and
  skips cleanly when no legacy targets exist or `pm2` is not installed on the host. Rolling back
  into a retained legacy PM2 manifest fails closed before stopping any service with
  `runtime-target-kind-unsupported`.
- **`devkit-doctor` migration diagnostics**: detects legacy PM2 files and fields
  (`ecosystem*.config.*`, `createPm2Supervisor`, `runtime.mode`, `stopExitPolicy`,
  `predecessorStopPolicyAdoptions`) and prints concrete instructions for migrating to `defineApp`
  and `devkit.dev.ts`.

For complete runnable TypeScript references, see:
- [`examples/bun-systemd-nextjs-release.ts`](../../examples/bun-systemd-nextjs-release.ts) — production `defineManagedApplicationRelease` and `createSystemdSupervisor` with automatic traffic-switch routing;
- [`examples/bun-dev-stand.ts`](../../examples/bun-dev-stand.ts) — repository-level `defineDevStand` declaration for `devkit-dev`.

## Migration roadmap at a glance

```text
Phase 1: Upgrade StitchDevKit on the host and in the repository
   ↓
Phase 2: Move shared dev stands to systemd (dev-stands.slice + release-memory/v1)
   ↓
Phase 3: Move disruptive production apps one by one (adopt → first-host → cutover → verify)
   ↓
Phase 4: Move zero-downtime HTTP apps in two separate releases (disruptive first → handoff second)
   ↓
Phase 5: Retire PM2 and pm2-logrotate once zero workloads remain
```

| Workload shape | Recommended API | Cutover strategy | Key primitives |
|---|---|---|---|
| Single-process or multi-role Bun / Next.js app | `defineApp` (`stitchdevkit/app`) or `defineManagedApplicationRelease` (`stitchdevkit/release`) | Single release (`disruptive`) | `runtime` (`launcher`, `user`, `group`, optional `unit`/`probe`), `runtimeStatePaths`, `roles[].dependsOn`, `DEFAULT_MANAGED_LOG_LIFECYCLE` |
| Custom multi-process layout | `defineReleaseProject` + `createSystemdSupervisor` (`stitchdevkit/release/adapters`) | Single release (`disruptive`) | Per-process `boot`, `runtimeStatePaths`, `dependsOn`, `DEFAULT_MANAGED_LOG_LIFECYCLE` |
| Zero-downtime HTTP app | Either API above + the node's traffic switch | **Two-step cutover** (`disruptive` → `zero-downtime`) | Automatic traffic-switch wiring in `createSystemdSupervisor`, optional `singleInstance` pause mode, HTTP readiness on every routed role, `httpAvailabilityMeasurement` |
| Static assets only | `createStaticSupervisor` | Atomic symlink swap | `<runtimeRoot>/current` (see [`static-site-release.md`](./static-site-release.md)) |
| Shared Linux dev stands (`bun --watch`, `next dev`) | `defineDevStand` (`stitchdevkit/release/dev-stand`) + `devkit-dev` | Project by project | `devkit.dev.ts`, `devkit-dev up/apply/logs/status`, `outside-queue.json` (`exemptCgroups`), `release-memory/v1` |

---

## Phase 1: Upgrade StitchDevKit first

Always upgrade the host surface before adopting new systemd policy fields (`pauseSystemd`,
`keepSystemd`, `systemdSlice`, `standKinds`) or deploying systemd units with `dependsOn` or a
release through the traffic switch:

1. Upgrade the installed host surface (`devkit update`) on target Linux hosts.
2. Upgrade the `stitchdevkit` package in your project repository.
3. Verify host health before changing any service:

```bash
apps doctor --json
node-policy check
```

Older strict readers reject unknown keys in `/etc/stitchdevkit/release-memory.json`; completing
Phase 1 first guarantees every launcher and observer on the host understands the new fields.

---

## Phase 2: Migrate shared development stands (`defineDevStand` + `devkit-dev`)

Shared Linux development machines pause resident dev watchers (`next dev`, `bun --watch`) during
heavy queued runs (`devkit-run`, test gates) via `/etc/stitchdevkit/release-memory.json`. Rather
than hand-editing `.service` files in `/etc/systemd/system/` or maintaining untyped PM2
`ecosystem.dev.config.cjs` files, each repository declares its dev processes once in typed
TypeScript (`devkit.dev.ts`, `scripts/dev/stand-config.ts`, or `scripts/dev/dev-stand.ts`) and
operates them through `devkit-dev`. Systemd units remain a generated, ownership-fenced projection
on the host, never the source of truth.

### Step 2.1 — Exempt `dev.slice/dev-stands.slice` from outside-the-queue alerts (once per dev host)

Before starting any dev stand inside `dev-stands.slice`, add the canonical nested cgroup v2 path
(`sliceCgroupPath('dev-stands.slice') === 'dev.slice/dev-stands.slice'`, with **no** leading `/`)
to `/etc/stitchdevkit/outside-queue.json` under `exemptCgroups`:

```json
{
  "schema": "node-outside-queue/v1",
  "cpuPercent": 200,
  "windowSeconds": 5,
  "exemptCgroups": ["dev.slice/dev-stands.slice"]
}
```

Validate with:

```bash
node-policy check
```

### Step 2.2 — Declare `devkit.dev.ts` inside the repository

Create a typed, versioned `devkit.dev.ts` at the repository root (zero hardcoded host paths, zero
raw systemd directives — see [`examples/bun-dev-stand.ts`](../../examples/bun-dev-stand.ts)):

```ts
import { defineDevStand } from 'stitchdevkit/release/dev-stand';

export default defineDevStand({
  id: 'example-shop',
  slice: 'dev-stands.slice',
  envFile: '.env',
  roles: [
    {
      id: 'api',
      cwd: 'packages/backend',
      command: { executable: 'bun', args: ['--watch', 'src/index.ts'] },
      environment: { NODE_ENV: 'development', API_PORT: '4000' },
      memoryMb: 1024,
      stopTimeoutMs: 15_000,
      memoryPause: { mode: 'pausable', reason: 'Dev API watcher' },
    },
    {
      id: 'web',
      cwd: 'packages/frontend',
      command: { executable: 'bun', args: ['--bun', 'node_modules/.bin/next', 'dev', '-p', '3000'] },
      dependsOn: ['api'],
      environment: { NODE_ENV: 'development', PORT: '3000' },
      memoryMb: 2560,
      stopTimeoutMs: 15_000,
      memoryPause: { mode: 'pausable', reason: 'Next.js dev server' },
    },
  ],
});
```

A role that runs on a schedule instead of continuously declares `schedule`
(`{ schedule: { calendar: '*-*-* 03:00:00', catchUp: true } | { everyMs }, timeoutMs }`). Its service
is a `oneshot` with `TimeoutStartSec=` and no install section, and its timer of the same name
(`<unit>.timer`, the release's own schedule directives) is the unit `apply` enables and `up`
starts; `down` and `remove` stop the timer before a run that is going, and `remove` deletes both
(`dev-stand/scheduled-role.ts`). Such a role declares no `readiness`, `handshake`, `restart`,
`restartSec` or `restartBackoff`, no role depends on it, and its `memoryPause.mode` is `keep`: a
pause stops a service and its return starts it, which for a run is one run more. `devkit-dev
status` prints the role's timer on its own line — `armed (next …)`, `stopped (…)` after `down`, or
`timer missing` when its file is gone — beside the state of its last run, and the node's DEV stand
row reads the same timer: `scheduled`, `stopped` with `timer-not-armed`, `missing` with
`timer-missing`, or `observer-unknown` when the node cannot read it.

> [!NOTE]
> Systemd applies `EnvironmentFile=` after `Environment=`. Keep per-role variables such as `PORT`
> out of shared `.env` files, or declare a per-role `envFile` on individual roles.

Preview the rendered units and SHA-256 digests side-effect-free on any OS (Linux or macOS):

```bash
devkit-dev explain
```

### Step 2.3 — Switch the project's dev stand from PM2 to `devkit-dev`

1. Stop and delete the old PM2 dev process(es) for this project (`pm2 delete <names>`).
2. Apply the managed systemd units, synchronize `/etc/stitchdevkit/release-memory.json` (preserving
   every other project's `pauseSystemd` and `keepSystemd` entries), and
   start the stand in dependency wave order:

```bash
devkit-dev apply --sync-memory-policy
devkit-dev up
```

3. Use `devkit-dev` for day-to-day work without typing unit names:

```bash
devkit-dev status                  # live state, PID, RSS, SHA-256 drift, and active pause holds
devkit-dev restart api             # re-applies if devkit.dev.ts drifted, restarts one role
devkit-dev logs web --lines 100    # bounded journald read by role name (or --follow)
devkit-dev down                    # wave-ordered stop (dependents first)
devkit-dev remove --sync-memory-policy  # removes only units owned by this checkout
devkit-dev ready --wait 60 --json  # exit 0 once every role is ready; otherwise what holds each
devkit-dev ports --json            # TCP ports each role's processes listen on (from its cgroup)
devkit-dev graph --json            # conditions, start order, and the critical chain by systemd time
```

A role waits for the roles it depends on by condition. `dependsOn: [{ role: 'api', condition }]`
takes `started` (the provider's start returned), `healthy` (its readiness check passed, or its
handshake arrived; a role with neither is healthy once started) or `completed-successfully`. A bare
id waits for `healthy`, which is what it always meant, or for `completed-successfully` when it
names a job. A role with `job: { timeoutMs }` runs to its end when the stand comes up, as a
migration or a seed does. It is a `Type=oneshot` with `RemainAfterExit=yes`, so its success is the
unit's state until the stand goes down, and it carries no readiness, handshake, restart or
schedule. A job that ends in anything but exit 0 stops `up` with `dev-stand-job-failed`, systemd's
`Result` and the last twenty lines it wrote, and no role waiting for it is started. A condition
binds the roles one `up` starts: `up web` does not wait for a role it was not asked to start.

`up` applies the difference to a running stand. A role whose unit `apply` has just rewritten is
restarted. Every other running role is left as it runs: its `systemctl start` changes nothing.

4. Confirm host-wide policy consistency:

```bash
node-policy check
devkit stand-pauses --json
apps doctor --json
```

What `devkit-dev` guarantees under the hood:

- **Global host surface & host defaults:** the host installer exposes `/usr/local/bin/devkit-dev`
  (and `devkit dev`) alongside `node-policy`-managed `/etc/stitchdevkit/dev-stand-defaults.json`
  (`dev-stand-host-defaults/v1`, read with `O_NOFOLLOW`), providing machine-wide defaults for
  `user`, `group`, `allowRoot`, `bunPath`, and `preferredBinDirs` while explicit CLI flags always
  take precedence. Whether invoked from the compiled standalone host binary (`/$bunfs/`) or from
  a project's own `node_modules/.bin/devkit dev`, `devkit dev` evaluates `devkit.dev.ts` in a
  bounded external `bun --no-env-file` subprocess, so bare package imports resolve against the
  repository's own `node_modules` and whatever the declaration prints while it is evaluated
  (a `dotenv` banner, a debug line) stays out of `--json` output. The loader exits as soon as it
  has written what the declaration exported, so a timer or a client the declaration leaves open
  does not hold it until its 30 s deadline. The declaration imports
  `stitchdevkit/release/dev-stand`, which reaches the stand contract and its renderer and nothing
  else of the release, so it is evaluated once, in tens of milliseconds; the release barrel
  `stitchdevkit/release` no longer holds those names, and a declaration that still asks it for one
  is refused with the import to write. Read-only
  `devkit-dev status` infers `User=`/`Group=` from owned installed units
  on root-owned checkouts without requiring defaults, whereas mutating commands stay fail-closed
  (with `restart` preflighting defaults and identity before stopping any unit).
- **Shared runtime resolution & workspace PATH:** bare executables such as `bun` are ranked across
  four tiers (`preferredBinDirs`, shared system directories such as `/usr/local/bin`, other
  accessible `PATH` entries, and `/root` last) while verifying every intermediate symlink hop for
  non-root target traversal; rendered units prepend both role-local and repository-root
  `node_modules/.bin` to `PATH`. The bun that evaluates `devkit.dev.ts` is chosen from the same
  ranked list as the bun a role's `ExecStart` names (`rankedBunCandidates`), so the declaration and
  its units run one runtime. A named bun (`--bun-path`, or `bunPath` in host defaults) is the sole
  candidate: any value that is not an absolute path to a file (or symlink target) named `bun` fails
  closed with `dev-stand-executable-unsafe`.
- **Ownership fence:** every rendered unit carries a `[X-StitchDevKit-DevStand]` section (`Id`,
  `Role`, canonical checkout `Root`, and `Digest`). `apply` and `remove` open targets with
  `O_NOFOLLOW`, check vendor/host unit shadowing, and refuse to touch production or foreign units.
- **Hard kernel limits & clean stops:** `Slice=dev-stands.slice`, `KillMode=control-group`,
  `MemoryMax=<memoryMb>M` (bounding native watchers such as Turbopack where `NODE_OPTIONS` has no
  effect), `TimeoutStopSec=<stopTimeoutMs>ms`, and `StandardOutput=journal` / `StandardError=journal`.
- **Automatic memory pausing & recovery:** heavy runs pause active `pauseSystemd` units
  incrementally in declared order (`systemctl stop`), record holds in
  `<stateRoot>/release-memory-pauses/<pid>.json` (always recording `standKinds` with `'systemd'`),
  run `systemctl reset-failed` + `systemctl start` on return, skip manually restarted units,
  and detect `auto-restart` crash loops during the 30-second settle window.
- **Unified observation in `apps list` and `host-apps-snapshot/v3`:** on Linux hosts running
  `mode: 'systemd'`, managed `systemd` dev stands (`dev-stands.json` entries — either deriving
  roles automatically from installed `devkit-dev` `[X-StitchDevKit-DevStand]` units or declaring
  explicit `kind: 'systemd'` roles — and `[X-StitchDevKit-DevStand]` unit files) appear alongside
  catalog deployments with `.passport.json` identity, presentation assets
  (`host-apps-presentation-asset-read`), cgroup metrics, and honest `stopped`/`missing`/`failed`
  states; `apps doctor` accepts `stopped` development rows while degrading on `failed` or `missing` roles.

---

## Phase 3: Migrate `disruptive` production applications

### Step 3.1 — Translate your declaration from PM2 to `systemd`

| Area | PM2 declaration | `systemd` declaration | Notes |
|---|---|---|---|
| Runtime config | `runtime: { mode: 'pm2', processName, ... }` | `runtime: { launcher, user, group, unit?, probe?, logLifecycle?, ... }` | `launcher` is an absolute non-shell executable (e.g. `/usr/local/bin/bun`); `mode` is removed and `unit` defaults to `<processName>.service` |
| Log rotation | `pm2-logrotate` + file logs | `logLifecycle: DEFAULT_MANAGED_LOG_LIFECYCLE` | Uses `systemd-journal-namespace`; `apps logs` reads `LogNamespace` / `StandardOutput` automatically |
| Writable build caches | Often implicit under PM2 | Explicit `runtimeStatePaths` (e.g. `['.next/cache', '.next/server/route-cache']`) | Required under `ProtectSystem=strict`; the unit's group may cross `state` and the unit's account writes its own state paths (see "Who may enter a deployment" below) |
| Multi-process order | `roles[]` / `processes[].dependsOn` | Order `roles[]` providers-first + declare `dependsOn` | Renders sorted `After=<depUnit>` (never `PartOf=`/`Requires=`); `After=` orders systemd unit start only and does not prove application readiness — readiness comes from `Type=notify` (`handshake`) or explicit HTTP/command readiness probes alongside wave-ordered stop and reverse-wave start/recovery |
| Stop timeout | `process.stopTimeoutMs` | Derived from `application.shutdown` (managed) or `boot.stopTimeoutMs` (raw) | Remove PM2-only `process.stopTimeoutMs` |
| PM2-only fields | `mode`, `interpreterArgs`, `restart`, `stopExitPolicy`, `predecessorStopPolicyAdoptions` | **Remove** (use `launcherArgs` for flags like `['--bun']`) | Systemd handles signal exit, restart policy (`boot.policy`), and stop timeouts natively in the unit |

#### Who may enter a deployment

A deployment is entered by root, which runs the release, and by the group its units run as, and by
nobody else. The barrier is four directories every unit crosses to its code and its state: the
runtime root, `state`, `state/runtime` and `state/runtime/releases`. Each is `0o710`, owned by root
and by that group: the group may follow a path it knows and may list none of them; every other
account is refused at the runtime root, so it lists neither `releases` nor `state` and reads no file
of a release.

- **The group comes from the units that will run.** It is read from the `User=` and `Group=` of each
  unit file the release carries (`.release/systemd/<unit>`). Units running as root add nothing; a
  deployment of root units alone admits group root, which leaves it to root.
- **The group changes hands at activation, and nowhere else.** Once the previous release's units are
  stopped and before the next ones start, the barrier takes the next release's group. A rehearsal or
  a prepare never changes it, so a release being prepared under another group cannot take the state
  of the release that serves. A rollback reads the group from the unit files of the release it
  returns to and gives the barrier back to it. An activation that fails puts the barrier back as it
  found it before it restarts the previous units.
- **Units of one deployment run as one group.** Units of one release under two groups are refused
  (`release-unit-groups-diverge`), and so are the processes of one release keeping runtime state under
  two groups (`runtime-state-groups-diverge`). A handoff through the traffic switch keeps the old
  units serving while the new ones start, so a handoff that would change the group is refused
  (`deployment-group-changes-under-handoff`): change the group with an ordinary activation.
- **`state` belongs to DevKit.** Its mode and group are set by every activation, so a mode or a group
  an operator gave `state` to open it to another service (a web server serving uploads from it, a
  backup account reading it) does not survive the next release. Nothing but the units' group is let
  into `state`: keep what another service reads from it outside the runtime root.
- **A reader of the release tree is declared.** The node's web server serving a site, or the static
  part of an application, from `<runtimeRoot>/current` is not the deployment's group. It is named in
  the project's `deploymentReaders` (`[{ user: 'www-data' }]` or `[{ group: '<group>' }]`), and every
  activation makes the declared readers the only named entries of the runtime root's POSIX ACL, each
  with `--x`: it crosses the root and nothing more, the release tree inside is readable to it, and
  `state` still refuses it, so a reader of the code is not a reader of the secrets. A reader the
  project no longer names is taken off at the next activation; a failed activation puts the ACL back
  as it found it. A project with a `static` target and no reader is refused before the release
  (`deployment-readers-missing`), because its server would answer 403 to every page.
- **Inside the barrier the tree is readable.** The release tree is made under the engine's file
  creation mask, `0o022`, whatever the mask of the shell that started the release: the checkout, the
  build output and the directories that hold a state link are `0o755` and `0o644`. A file of a
  portable artifact takes `0o755` when it was built executable and `0o644` otherwise, whatever mask
  it was built under. A build that writes its output with narrower modes of its own on the node keeps
  them, so that output must be readable by the unit's account.
- **The state path itself** (`state/runtime/releases/<sha>/<path>`) is `0o750`, owned by the declared
  `user:group`, and its per-release parents are `0o710` with the unit's group. This is the only place
  under `state` the account can write.
- **What stays root's:** the binding environments under `state/runtime/systemd` are `0o600` in a
  `0o750` directory that only root reads; systemd reads them before it changes to the unit's account.
  The project environment file stays `0o600`, and the project's `stateDirectories` and the engine's
  receipts stay `0o750` with group root. Keep anything secret you place under `state` at `0o600`
  (files) or `0o750` (directories) with group root.
- **A static site is outside this model.** It is served by the static supervisor, not by a unit, and
  has no unit group to admit; its deployment keeps the modes the web server reads.

`packages/sdk/release/test/systemd-units-native.test.ts` exercises this on a real systemd
with a unit running as `nobody`: the unit writes and reads its state through the release's link, and
gets `EACCES` when it reads the project environment or its binding environment, or lists `state`,
`state/runtime` or `state/runtime/systemd`; another account (`daemon`) is refused at `state`.
`packages/sdk/release/test/managed-release-path-native.test.ts` runs a first release, an update and a
rollback through the node's engine entry under umask `077` and `022`, with the role answering over
HTTP from code and state the release made, while `daemon` and `www-data` list neither the runtime
root nor `releases` and read no file of the release.
`packages/sdk/release/test/managed-release-access-native.test.ts` rehearses and activates a release
under another group beside one that serves and rolls back to it, and releases from an artifact built
under umask `077`.

#### Managed multi-role example (`defineManagedApplicationRelease`)

- For a **single-role** app, declare `application.runtimeStatePaths`.
- For a **multi-role** app, declare `runtimeStatePaths` and `dependsOn` on each role entry (passing
  `application.runtimeStatePaths` alongside `roles` is refused so ownership is unambiguous).
- Every `runtimeStatePaths` entry must be a canonical normalized relative POSIX path nested
  strictly inside one of the declared `outputs`, with no overlap against other state paths,
  entrypoints, or `wireServices` descriptors.

```ts
import { defineManagedApplicationRelease } from 'stitchdevkit/release';
import { DEFAULT_MANAGED_LOG_LIFECYCLE } from 'stitchdevkit/release/adapters';

export const managedRelease = defineManagedApplicationRelease({
  application: {
    id: 'example-shop',
    entrypoint: '.next/standalone/server.js',
    inputs: ['src/**', 'package.json', 'bun.lock'],
    databaseInputs: ['prisma/migrations/**'],
    outputs: ['.next', 'dist'],
    scripts: { check: 'check', test: 'test', lifecycle: 'test:lifecycle', build: 'build' },
    resourceBudget: { memoryMb: 512, cpuPercent: 100 },
    roles: [
      {
        id: 'api',
        entrypoint: 'dist/api.js',
        unit: 'example-shop-api.service',
        portEnvironmentName: 'API_PORT',
        readiness: { kind: 'http', url: 'http://127.0.0.1:4000/health', timeoutMs: 10_000 },
        runtimeStatePaths: ['dist/cache'],
      },
      {
        id: 'web',
        entrypoint: '.next/standalone/server.js',
        unit: 'example-shop-web.service',
        portEnvironmentName: 'WEB_PORT',
        readiness: { kind: 'http', url: 'http://127.0.0.1:3000/api/health', timeoutMs: 15_000 },
        runtimeStatePaths: ['.next/cache', '.next/server/route-cache'],
        dependsOn: ['api'],
      },
    ],
    runtime: {
      unit: 'example-shop-api.service',
      launcher: '/usr/local/bin/bun',
      user: 'shopapp',
      group: 'shopapp',
      logLifecycle: DEFAULT_MANAGED_LOG_LIFECYCLE,
      probe: { kind: 'http', url: 'http://127.0.0.1:4000/health', timeoutMs: 10_000 },
    },
  },
  project: {
    branch: 'main',
    githubWorkflow: 'deploy.yml',
    stateDirectories: ['logs', 'runtime'],
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
  },
});
```

#### Lower-level `createSystemdSupervisor`

When using `defineReleaseProject` directly, use
`createSystemdSupervisor({ processes })` from
`stitchdevkit/release/adapters`, declare per-process `boot` (`launcher`, `args`, `user`, `group`,
`probe`, optional `stopTimeoutMs`, `policy`, and `logLifecycle: DEFAULT_MANAGED_LOG_LIFECYCLE`),
and keep `runtimeStatePaths`, `dependsOn` (by process `name`), and optional `singleInstance` on each
`processes[]` entry. Traffic-switch routing is wired automatically for every declared systemd route.

### Step 3.2 — Host preflight (before touching live traffic)

1. Provision the Linux service user and group (`boot.user` / `boot.group`) on the target host and
   verify permissions on the `0600` environment file the node answers for the deployment
   (`explain --node`, `nodeFacts.facts.environmentFile`).
2. Run adoption and read-only host readiness checks:

```bash
bun scripts/release/runner.ts adopt
bun scripts/release/runner.ts first-host
```

Fix every `missing` or `conflicting` check before starting the cutover.

### Step 3.3 — Live cutover sequence

1. **Stop the legacy PM2 process(es)** immediately before deploying so TCP ports and exclusive
   locks are never contested by both supervisors:

```bash
pm2 stop <process-names>
```

2. **Deploy the canonical `systemd` release:**

```bash
bun scripts/release/runner.ts deploy
```

3. **Verify live operation and telemetry:**

```bash
apps list
apps logs <project>/<deployment>/production/<target> --lines 100
apps failures <project>/<deployment>/production/<target> --limit 50
apps doctor --json
```

Confirm:
- exact release SHA matches across `apps list`, verification receipt, and `/proc` readback;
- `apps logs` reads cleanly from the unit's `LogNamespace` (or declared `StandardOutput=append:/...`
  / `file:/...`; failing `systemctl show` fails closed rather than silently falling back);
- external HTTP/API/bot user paths succeed.

4. **Remove legacy PM2 persistence** ONLY after Step 3 verification passes so a host reboot cannot
   resurrect the old PM2 process alongside the enabled systemd unit:

```bash
pm2 delete <process-names>
pm2 save
```

### Step 3.4 — Rollback matrix

| Failure point | Exact recovery action |
|---|---|
| Cutover fails **before** the first `systemd` release is verified | Stop and disable any newly installed unit (`systemctl disable --now <unit>`), restart the previous verified PM2 generation (`pm2 start <process-names>`), and diagnose from `attempt.json` and `journalctl -u <unit>`. |
| Regression discovered **after** a verified `systemd` release | Run the normal StitchDevKit rollback command. DevKit restores the previous immutable release's unit file, environment binding, and `runtimeStatePaths` in reverse `dependsOn` wave order (providers before dependents). |

---

## Phase 4: Migrate `zero-downtime` HTTP applications (two-step cutover)

**Never combine a supervisor migration (`pm2` → `systemd`) and initial zero-downtime handoff
adoption in the same release.** Perform two separate, independently verifiable deploys:

### Step 4.1 — Release 1: Switch supervisor to `systemd` in `disruptive` mode

1. Move the application declaration from PM2 to `systemd` with
   `processActivation: { targetBindingStrategy: 'disruptive' }` while keeping
   `availabilityMeasurement: httpAvailabilityMeasurement(...)` attached.
2. Execute Phase 3 (preflight → stop legacy PM2 → `deploy` → verify `apps list` / `apps logs` /
   `apps doctor` → delete legacy PM2 rows and `pm2 save`).
3. Confirm canonical units survive `apps restart <selector>` and pass all probes cleanly.

### Step 4.2 — Release 2: Release through the node's traffic switch and enable `zero-downtime`

The node declares and installs its traffic switch
([`traffic-switch.md`](./traffic-switch.md)); `createSystemdSupervisor` wires every routed role
through it automatically without any switching option in the declaration:

```text
Dual-slot role (default):
old canonical systemd unit(s) serving, the switch routing to them
  → standby unit of each routed role, written with the release, started on its standby port
  → the standby units are observed at the exact SHA, releaseRoot and standby ports
  → the switch moves each route to its standby port once its readiness path answers
  → stop old canonical units (dependency wave order) + install/start new canonical units
  → the switch moves each route back to the deployment's port once it answers
  → the standby units are stopped and removed (cleanup failure warns without stopping final)

Single-instance role (`singleInstance: true` or `singleInstance: { maxPauseMs }`):
old canonical systemd unit serving behind the switch
  → switch pauses incoming requests (draining in-flight requests within `maxPauseMs`)
  → stop old canonical unit + install/start new canonical unit
  → verify unit binding + switch resumes after HTTP readiness passes (or rolls back and resumes previous)
```

1. Release 1 on a node that declares its switch is disruptive and puts the routes behind it; a
   zero-downtime release refuses a route nginx does not yet send through the switch
   (`traffic-switch-routes-not-behind-switch`). Both `defineManagedApplicationRelease` and
   `createSystemdSupervisor({ processes })` wire the switch automatically for every declared route.
   The engine checks preflight before `current` moves, whatever the strategy: a disruptive release
   on a node that declares a switch is refused there too when the switch does not answer or when a
   `singleInstance` role's `maxPauseMs` exceeds the switch ceiling
   (`traffic-switch-pause-exceeds-ceiling`). It refuses before anything starts on a node without a
   switch (`traffic-switch-not-installed`), a routed role without an HTTP readiness
   (`traffic-switch-readiness-missing`), a changed role no route serves
   (`traffic-switch-role-without-route`), a route whose process reads several ports and names none
   of them (`traffic-switch-route-port-ambiguous`), a dual-slot role the node issued no standby port
   (`traffic-switch-standby-port-missing`) and a route sealed on another port than the one the node
   issued (`traffic-switch-route-port-differs`). Whether nginx sends a route through the switch is
   read from the route the node installed (its fragment's upstream is the switch's listening
   address), not from the services the switch holds. A role or unit named with the standby suffix
   (`api-standby.service`, `api.standby`) is refused by name (`systemd-role-name-reserved`): it is
   the name the standby of another role takes.
2. On a node with a switch every dual-slot routed port is placed with a standby port beside it, from
   the same range. Single-instance roles (`singleInstance`) need no standby port and render no
   standby unit.
3. Flip `processActivation.targetBindingStrategy` to `'zero-downtime'`, deploy, and verify external
   continuity through `serviceAvailability` (measured by `availabilityMeasurement` with zero outage
   intervals) and confirm standby units are cleanly removed (`processActivation.interruptionMs` is
   `null` for handoffs because route continuity is measured externally rather than assumed as a
   constant).
4. On any failure during final unit start or traffic switch, the overlap handoff restores traffic
   back to the running standby candidate before running final cleanup and restoring predecessor unit
   checkpoints and bindings; once the final generation is serving, a failure retiring the standby
   unit is reported on `processActivation.cleanupFailure` without stopping or rolling back the live
   final unit. In `singleInstance` pause mode, a start or readiness failure rolls back to the
   previous unit and lifts the pause on the switch so requests are never left stuck.

---

## Phase 5: Retire PM2 on the host

Once every production application on a host runs on `systemd` (or `static`) and every dev stand on
a shared dev host runs in `dev-stands.slice`:

1. Confirm `pm2 jlist` reports no application processes (only `pm2-logrotate`, if still installed).
2. On a dev host, ensure `/etc/stitchdevkit/release-memory.json` contains only `pauseSystemd` / `keepSystemd` / `systemdSlice` (removing any legacy `pausePm2` / `keepPm2` keys via `node-policy write --file <candidate.json>`) and confirm `node-policy check` passes.
3. Stop and disable the host PM2 service (which also retires `pm2-logrotate`, since `journald`
   namespaces and [`node-owned-logging.md`](./node-owned-logging.md) now own log retention).
4. Run a final `apps doctor --json` check to confirm the host is green without PM2.

## Related specifications

- [`managed-application-runtime.md`](./managed-application-runtime.md) — `defineManagedApplicationRelease`, `ProtectSystem=strict`, sockets, directories, and state publisher
- [`runtime-generation.md`](./runtime-generation.md) — immutable generation descriptors, `dependsOn` waves, and rollback evidence
- [`availability-and-switching-policy.md`](./availability-and-switching-policy.md) — `zero-downtime` vs `disruptive` policy and `httpAvailabilityMeasurement`
- [`shared-run-admission.md`](./shared-run-admission.md) — `release-memory/v1`, `outside-queue.json`, `node-policy`, and `devkit stand-pauses`
- [`node-owned-logging.md`](./node-owned-logging.md) — host-owned logging and route-fragment contracts
- [`host-apps-operator.md`](./host-apps-operator.md) — `apps` CLI, `apps logs`, `apps failures`, and catalog-fenced restarts
