---
title: Migrating from PM2 to systemd
description: Complete generic step-by-step migration plan for moving single-process, multi-role, zero-downtime and shared development workloads from PM2 to systemd without degradation.
type: architecture
status: active
created: 2026-12-07 11:00 +04:00
updated: 2026-12-07 23:15 +04:00
---

# Migrating from PM2 to systemd

This guide is the complete, self-contained migration plan for any project upgrading StitchDevKit and
moving Linux production applications and shared development stands from PM2 to native `systemd`.
PM2 remains an optional supported adapter during gradual transitions, so you can move one host and
one service at a time without degradation.

For complete runnable TypeScript references, see:
- [`examples/bun-systemd-nextjs-release.ts`](../../examples/bun-systemd-nextjs-release.ts) — production `defineManagedApplicationRelease` and `createSystemdSupervisor` with `createSystemdTargetBindingHandoff`;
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
| Single-process or multi-role Bun / Next.js app | `defineManagedApplicationRelease` (`stitchdevkit/release`) | Single release (`disruptive`) | `runtime.mode: 'systemd'`, `runtimeStatePaths`, `roles[].dependsOn`, `DEFAULT_MANAGED_LOG_LIFECYCLE` |
| Custom multi-process layout | `defineReleaseProject` + `createSystemdSupervisor` (`stitchdevkit/release/adapters`) | Single release (`disruptive`) | Per-process `boot`, `runtimeStatePaths`, `dependsOn`, `DEFAULT_MANAGED_LOG_LIFECYCLE` |
| Zero-downtime HTTP app | Either API above + `createSystemdTargetBindingHandoff` | **Two-step cutover** (`disruptive` → `zero-downtime`) | `createSystemdTargetBindingHandoff`, `observeSystemdStandbyUnits`, `httpAvailabilityMeasurement` |
| Static assets only | `createStaticSupervisor` | Atomic symlink swap | `<runtimeRoot>/current` (see [`static-site-release.md`](./static-site-release.md)) |
| Shared Linux dev stands (`bun --watch`, `next dev`) | `defineDevStand` (`stitchdevkit/release`) + `devkit-dev` | Project by project | `devkit.dev.ts`, `devkit-dev up/apply/logs/status`, `outside-queue.json` (`exemptCgroups`), `release-memory/v1` |

---

## Phase 1: Upgrade StitchDevKit first

Always upgrade the host surface before adopting new systemd policy fields (`pauseSystemd`,
`keepSystemd`, `systemdSlice`, `standKinds`) or deploying systemd units with `dependsOn` /
`systemdTargetBindingHandoff`:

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
import { defineDevStand } from 'stitchdevkit/release';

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
   every other project's `pausePm2`, `keepPm2`, `pauseSystemd`, and `keepSystemd` entries), and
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
```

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
  take precedence. When invoked from the compiled standalone host binary (`/$bunfs/`),
  `devkit-dev` evaluates `devkit.dev.ts` in a bounded external `bun --no-env-file` subprocess so
  bare package imports resolve against the repository's own `node_modules`. Read-only
  `devkit-dev status` infers `User=`/`Group=` from owned installed units
  on root-owned checkouts without requiring defaults, whereas mutating commands stay fail-closed
  (with `restart` preflighting defaults and identity before stopping any unit).
- **Shared runtime resolution & workspace PATH:** bare executables such as `bun` are ranked across
  four tiers (`preferredBinDirs`, shared system directories such as `/usr/local/bin`, other
  accessible `PATH` entries, and `/root` last) while verifying every intermediate symlink hop for
  non-root target traversal; rendered units prepend both role-local and repository-root
  `node_modules/.bin` to `PATH`.
- **Ownership fence:** every rendered unit carries a `[X-StitchDevKit-DevStand]` section (`Id`,
  `Role`, canonical checkout `Root`, and `Digest`). `apply` and `remove` open targets with
  `O_NOFOLLOW`, check vendor/host unit shadowing, and refuse to touch production or foreign units.
- **Hard kernel limits & clean stops:** `Slice=dev-stands.slice`, `KillMode=control-group`,
  `MemoryMax=<memoryMb>M` (bounding native watchers such as Turbopack where `NODE_OPTIONS` has no
  effect), `TimeoutStopSec=<stopTimeoutMs>ms`, and `StandardOutput=journal` / `StandardError=journal`.
- **Automatic memory pausing & recovery:** heavy runs pause active `pauseSystemd` units
  incrementally in declared order (`systemctl stop`), record holds in
  `<stateRoot>/release-memory-pauses/<pid>.json` (omitting `standKinds` when all paused stands are
  PM2), run `systemctl reset-failed` + `systemctl start` on return, skip manually restarted units,
  and detect `auto-restart` crash loops during the 30-second settle window.
- **Unified observation in `apps list` and `host-apps-snapshot/v2`:** on Linux hosts whose
  `apps-profile.json` `adapters` include `'systemd'` (both hybrid `mode: 'pm2'` and `mode: 'systemd'`),
  managed `systemd` dev stands (`dev-stands.json` `kind: 'systemd'` roles and `[X-StitchDevKit-DevStand]`
  unit files) appear alongside PM2 or catalog deployments with `.passport.json` identity, presentation
  assets (`host-apps-presentation-asset-read`), cgroup metrics, and honest `stopped`/`missing`/`failed`
  states; `apps doctor` accepts `stopped` development rows while degrading on `failed` or `missing` roles.

---

## Phase 3: Migrate `disruptive` production applications

### Step 3.1 — Translate your declaration from PM2 to `systemd`

| Area | PM2 declaration | `systemd` declaration | Notes |
|---|---|---|---|
| Runtime mode | `runtime: { mode: 'pm2', processName, ... }` | `runtime: { mode: 'systemd', unit, launcher, user, group, probe, logLifecycle, ... }` | `launcher` is an absolute non-shell executable (e.g. `/usr/local/bin/bun`) |
| Log rotation | `pm2-logrotate` + file logs | `logLifecycle: DEFAULT_MANAGED_LOG_LIFECYCLE` | Uses `systemd-journal-namespace`; `apps logs` reads `LogNamespace` / `StandardOutput` automatically |
| Writable build caches | Often implicit under PM2 | Explicit `runtimeStatePaths` (e.g. `['.next/cache', '.next/server/route-cache']`) | Required under `ProtectSystem=strict`; engine sets `0o751` traverse + `0o750` `chown(uid, gid)` automatically while keeping `0o600` env files private |
| Multi-process order | `roles[]` / `processes[].dependsOn` | Order `roles[]` providers-first + declare `dependsOn` | Renders sorted `After=<depUnit>` (never `PartOf=`/`Requires=`); wave-ordered stop, reverse-wave start & recovery |
| Stop timeout | `process.stopTimeoutMs` | Derived from `application.shutdown` (managed) or `boot.stopTimeoutMs` (raw) | Remove PM2-only `process.stopTimeoutMs` |
| PM2-only fields | `interpreterArgs`, `restart`, `stopExitPolicy`, `predecessorStopPolicyAdoptions` | **Remove** | Systemd handles signal exit, restart policy (`boot.policy`), and stop timeouts natively in the unit |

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
      mode: 'systemd',
      runtimeRoot: '/srv/example-shop',
      environmentFile: '/etc/example-shop.env',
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
    sshHost: 'prod.example.invalid',
    githubWorkflow: 'deploy.yml',
    repositoryRoot: '/srv/example-shop/repo.git',
    stateDirectories: ['logs', 'runtime'],
    runtimeErrorSignals: { errorLog: [], combinedLog: ['\\bReferenceError\\b'] },
  },
});
```

#### Lower-level `createSystemdSupervisor`

When using `defineReleaseProject` directly, replace `createPm2Supervisor()` with
`createSystemdSupervisor({ processes, targetBindingHandoff? })` from
`stitchdevkit/release/adapters`, declare per-process `boot` (`launcher`, `args`, `user`, `group`,
`probe`, optional `stopTimeoutMs`, `policy`, and `logLifecycle: DEFAULT_MANAGED_LOG_LIFECYCLE`),
and keep `runtimeStatePaths` and `dependsOn` (by process `name`) on each `processes[]` entry.

### Step 3.2 — Host preflight (before touching live traffic)

1. Provision the Linux service user and group (`boot.user` / `boot.group`) on the target host and
   verify permissions on the `0600` environment file (`runtime.environmentFile`).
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

### Step 4.2 — Release 2: Attach `createSystemdTargetBindingHandoff` and enable `zero-downtime`

Compose `createSystemdTargetBindingHandoff(...)` and `observeSystemdStandbyUnits(...)` from
`stitchdevkit/release/adapters`:

```text
old canonical systemd unit(s) serving
  → startCandidate (standby systemd units bound to candidate releaseRoot on alternate ports)
  → inspectCandidate (observeSystemdStandbyUnits proves exact SHA, releaseRoot, and standby ports)
  → assertCandidateReady + optional warmCandidate
  → switchTrafficToCandidate + assertServing('candidate')
  → stop old canonical units (dependency wave order) + install/start new canonical units
  → inspect canonical units + assertFinalReady + optional warmFinal
  → switchTrafficToFinal + assertServing('final')
  → cleanupCandidate (stop/remove standby units)
```

1. Pass the handoff into `createSystemdSupervisor({ processes, targetBindingHandoff })` or into
   `defineManagedApplicationRelease({ ..., systemdTargetBindingHandoff })` (passing
   `systemdTargetBindingHandoff` under `runtime.mode: 'pm2'` is refused).
2. **Respect the `routes: []` boundary:** when your handoff callbacks switch reverse-proxy
   upstreams dynamically (for example rewriting an nginx upstream include between canonical and
   standby ports), declare `routes: []` (or keep only static outer routes not touched by the
   handoff) so node route-fragment publication cannot overwrite the active standby upstream
   mid-cutover.
3. Flip `processActivation.targetBindingStrategy` to `'zero-downtime'`, deploy, and verify that
   `availabilityMeasurement` records `interruptionMs: 0` and standby units are cleanly removed.
4. On any failure during final unit start or traffic switch, the handoff state machine restores
   traffic back to the running standby candidate before running final cleanup and restoring
   predecessor unit checkpoints and bindings.

---

## Phase 5: Retire PM2 on the host

Once every production application on a host runs on `systemd` (or `static`) and every dev stand on
a shared dev host runs in `dev-stands.slice`:

1. Confirm `pm2 jlist` reports no application processes (only `pm2-logrotate`, if still installed).
2. On a dev host, remove `pausePm2` and `keepPm2` from `/etc/stitchdevkit/release-memory.json` via
   `node-policy write --file <candidate.json>` and confirm `node-policy check` passes.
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
