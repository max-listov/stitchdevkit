---
title: Fast reversible dev delivery from a working tree
description: Iterating on StitchDevKit changes directly on fleet nodes and consumers without full release gates, tags, npm OIDC or GitHub Releases, with zone-mark guardrails and clean rollback.
type: architecture
status: active
created: 2026-12-01 20:35 +08:00
updated: 2026-12-21 22:10 +04:00
---

# Fast reversible dev delivery

Releases are savepoints and the signed distribution channel for npm and GitHub Release consumers.
For rapid iteration on fleet nodes (both `inner` and `outer`) and local consumer checkouts,
StitchDevKit provides a separate, reversible working-tree delivery loop that skips the full
10-minute gate suite, Git tags, npm OIDC and GitHub Releases while preserving signed-authority
isolation and verifiable rollback.

## Delivered layers

| Layer | Command | What is built and installed |
|---|---|---|
| Local or remote node surface / CLI (and `devkit-switch` on Linux) | `bun run dev:deliver --local --confirm` or `--ssh <alias> --confirm` | Packs `packages/sdk` from the working tree, computes a SHA-256 `buildHash`, compiles into a dedicated `<libraryRoot>/<version>-dev.<shortHash>` generation slot (leaving the signed `<libraryRoot>/<version>` directory untouched), records `<stateRoot>/dev-build.json`, places an automatic update hold (when no manual hold existed), and verifies the active `buildHash` via `devkit status --json`. On Linux, when the setting `traffic-switch` is set, builds `devkit-switch-<version>-linux-<arch>` from `traffic-switch/` (matching the target node's architecture via the pinned Go toolchain, cached once per architecture per run), passes it to `apps-install` (`--traffic-switch-asset` / `--traffic-switch-sha256`), and reconciles the running switch (or removes its units and binary when the declaration is absent), failing with `dev-delivery-traffic-switch-failed` if the switch refused or remains drifted (after recording `dev-build.json` so `dev:restore` stays available) |
| Family package in a consumer (including `stitchdevkit`) | `devkit preview add <package-dir \| archive.tgz> [project-root] [--sha256 <hex>] --confirm` (see [A family package from a working tree in a consumer](#a-family-package-from-a-working-tree-in-a-consumer)) | Writes `vendor/<slug>/<slug>-preview-<12hex>.tgz`, points every declaring manifest at it with canonical `fileSpec` (`file:./vendor/...` at root, `file:../../vendor/...` nested), pins every copy across every install root via `overrides.<name>`, records `.devkit/previews/<slug>.json` (`package-preview/v1`), and installs boundaries deepest first. Leave uncommitted for a local trial; commit only when releasing on an unpublished version. Return to npm with `devkit preview retire <name> [--version <version>] --confirm` (or `devkit consumer-update .` for `stitchdevkit`). Maintainer batch helper from the DevKit checkout: `bun run dev:deliver --consumer <dir>... --preview --confirm` |
| Read-only status | `bun run dev:status [--local] [--consumer <dir>...]` / `devkit status --json` / `devkit preview [project-root] [--json]` | Surfaces `devBuild` (`node-dev-delivery/v1`: `buildHash`, `generationName`, `previousReleaseVersion`, `holdCreatedByDevDelivery`) alongside `installedVersion` and `hold`; for each `--consumer`, the previews it holds (`target: consumer`, `previews`) |

Before packing, the SDK sets executable files to `0755` and all other files to `0644`. This includes
generated files, bundled dependencies and files restored from the build cache. The archive hash
therefore preserves the executable bit across hosts with different umasks.

A package this checkout takes from its tree (`file:` in the root `overrides`) is not on npm, so a node
could not install a build that needs it. `dev:deliver` takes the archives of such packages with the
build, locally and over `--ssh`, and the node installs exactly those. The packed build pins the version its
archive has, so a project that has another build of that package is told so by `devkit doctor`. A build that is already packed
names them itself: `dev-delivery-remote.mjs deliver --tarball <archive> --tree-package <archive> …`,
once for each. A signed release never carries one: it refuses until the package is published.

Without `--confirm`, `dev:deliver` and `dev:restore` perform a read-only dry-run and modify nothing.
A delivery needs the folders of the node to be writable by the account that runs it: settings, state,
commands and installed versions. The dry run asks the same and refuses with
`dev-delivery-folder-not-writable`, naming the folder.

A delivery to a machine ends by asking the login shell of the account which `devkit` it starts, and
answers `delivered` only when that is the command it installed. Another program under the name,
found earlier on `PATH`, refuses with `dev-delivery-command-shadowed` and both paths: the node is
installed, and people would still type the other one. The command of the earlier `install.sh` is
removed before that by the installation itself ([node-update.md](./node-update.md)).

The host is entered like a release target, through DevKit's ssh builder: no agent, X11 or port
forwarding, DevKit's own connection master, `BatchMode` and a 20 s connection bound
(`managed-deployment.md`, «How DevKit enters a host over ssh»); the remote scripts reach no other host
and need none of it.
For `--ssh <alias>`, a dry-run copies only the bundled remote runner (not the tarball) into a
temporary staging directory on the host, runs the same read-only guards as `--confirm`
(the zone mark, `production` profile guardrail, and `dev-build.json` readability), reports
either `dry-run`/`already-release` or the exact refusal, writes nothing outside staging, and removes
the staging directory on exit.

## Guardrails and signed-update authority

- **Unsigned by construction:** tree dev builds never receive an Ed25519 release signature, never
  touch `SHA256SUMS.sig`, `release-keys.json`, npm registries or GitHub Releases, and cannot satisfy
  the `install.sh` of a release or `devkit update`.
- **Zone-marked fleet nodes:** the machine's zone is read from its shared zone mark
  `<targetRoot>/etc/stitch/zone`, one word, `inner` or `outer` (`readNodeZone`,
  `packages/sdk/release/src/node/zone.ts`). The zone is assigned by the owner and written onto the
  machine when it joins the fleet, so DevKit keeps no marker of its own. Both `inner` and `outer`
  fleet nodes accept `dev:deliver` (outer-node network isolation remains enforced separately by
  `OuterNodeCallRefusal` in `packages/sdk/release/src/node/zone.ts`). A machine without a zone or
  with a mark that is not exactly one of the two words is refused (`node-zone-missing`,
  `node-zone-invalid`, `node-zone-unreadable`).
- **Production guardrail:** any node whose profile declares `environment: "production"` refuses
  `dev:deliver` unless both `--confirm` and `--allow-production` are explicitly passed.
- **Dedicated generation slot:** dev installations land in `<version>-dev.<12-hex>` rather than
  overwriting `<version>`. Repeated deliveries of the same unreleased version always recompile cleanly
  and never corrupt the installed signed release.
- **Single implementation across `--local` and `--ssh`:** remote SSH delivery and restore copy a
  single Bun bundle compiled from `scripts/dev-delivery/remote-cli.ts`, which executes the same
  `scripts/dev-delivery/local-node.ts`, `packages/sdk/release/src/host-apps/paths.ts`
  (`hostAppsPlatformPaths`), `packages/sdk/release/src/host-apps/profile.ts` (`readHostAppsProfile`)
  and `packages/sdk/release/src/node/update/dev-build.ts` logic as `--local` and delegates signed
  restore updates to the remote node's installed `devkit update --json` CLI. Records written by
  `--local` and `--ssh` use the same platform paths (including `.../apps/bin` on macOS) and the same
  `stitchdevkit-node` binary hash, so either mode restores a record written by the other.
- **Fail-closed corrupt state:** an unreadable or schema-invalid `<stateRoot>/dev-build.json`
  refuses both `dev:deliver` and `dev:restore` (`node-dev-build-invalid` /
  `node-dev-build-unreadable`) rather than silently treating the host as clean.
- **Preserved manual holds:** `dev-build.json` records `holdCreatedByDevDelivery`. If an operator had
  placed a manual `devkit hold` before `dev:deliver`, `dev:restore` leaves that manual hold intact.

## Clean rollback to the signed release

```bash
bun run dev:restore --local --confirm
bun run dev:restore --ssh <alias> --confirm
```

1. Releases the update hold only when `holdCreatedByDevDelivery` is `true`.
2. Verifies the recorded `previousBinarySha256` against `<libraryRoot>/<previousReleaseVersion>/stitchdevkit-node`
   when present on disk.
3. Runs the canonical signed `devkit update` flow — both `github-releases` and `signed-origin`
   updaters detect an active `dev-build.json` or `current -> *-dev.*` generation and force reinstallation
   even when `installedVersion === targetVersion`, restoring commands, `controller.json`, node plane,
   the resident service and — on Linux via GitHub Releases — the declared `devkit-switch` binary
   from that signed release (or removing `devkit-switch` units and binary when
   the setting `traffic-switch` was taken back).
4. Removes `<stateRoot>/dev-build.json` and all `*-dev.*` generation directories, checks on Linux
   that a declared `devkit-switch` answers with the restored signed version and an undeclared node
   has no leftover switch units or binary (`dev-restore-traffic-switch-failed` otherwise), and leaves
   `devkit status --json` with `devBuild: null` and `selfVerification: "verified"`.

### A release on a node that runs a dev build

A release reads this node's `devkit status --json` before its first stage and says what its
`node-update` stage will do, because a hold met only there is met after GitHub and npm have
published (`scripts/release/node-hold.ts`):

| On the node | Line before the first stage | `node-update` |
|---|---|---|
| a dev build of the version being released, hold created by `dev:deliver` | `node-dev-build-superseded` | runs `bun run dev:restore --local --confirm`, then `devkit update` |
| a dev build of another version, or under a manual hold | `node-dev-build-held` | stops and names the restore command; nothing is replaced |
| a manual hold, no dev build | `node-updates-held` | stops; the hold is the operator's |
| nothing held | none | `devkit update` |

A dev build of the released version is that version's candidate tried early, so the signed
release supersedes it; any other build or hold is somebody's decision about the node. The node is
not the publication: none of these refuses the release, and `node-update` stays optional.

## A family package from a working tree in a consumer

Every family package — including `stitchdevkit` itself — reaches a consumer checkout from its
working tree in one form (`packages/sdk/src/package-preview-add.ts`,
`packages/sdk/src/package-preview.ts`, `packages/sdk/src/package-preview-retire.ts`):

```bash
devkit preview add <package-dir> [project-root] --confirm
devkit preview add <archive.tgz> [project-root] --sha256 <hex> --confirm
devkit preview [project-root] [--json]
devkit preview retire <name> [--version <version>] [project-root] [--confirm]
```

To preview `stitchdevkit` from its source checkout, pass `<devkit-checkout>/packages/sdk` (the
repository root `stitchdevkit-workspace` is refused with `package-preview-devkit-workspace`). To
preview `stitchdevkit` into several consumer checkouts from its own checkout with one pack and the
active `verify`/`gate` queue guard, run the thin batch wrapper
`bun run dev:deliver --consumer <dir>... --preview [--no-check] --confirm`, which delegates each
checkout to `previewPackage`. For a package whose owner publishes a local dev archive via
`publishDevSdk` (`stitchdevkit/dev-sdk`), pass that `.tgz` path with `--sha256`.

### Layout, pinning, and single-copy guarantee

1. **Archive:** For a package directory, `add` runs `bun pm pack` (so the package's `prepack`
   builds it). When the package declares `scripts.build` without `scripts.prepack` (and `prepare`
   is not already a direct `build` call), `add` runs `bun run build` before `bun pm pack` and
   checks that declared built entry files under `dist`/`build`/`lib`/`out` exist. When neither
   `prepack` nor `build` is declared, `add` refuses with `package-preview-build-missing` or
   `package-preview-stale-build` if declared built output under `dist`/`build`/`lib`/`out` is
   missing or older than `src/` (packages whose sources are the shipped payload pass untouched).
   For `stitchdevkit`, `add` spawns `bun --no-env-file <source>/src/package-cli.ts
   --review-tree --no-cache` with `DEVKIT_LIBRARY_BUILD_CACHE` cleared so compiled binaries and
   older installed CLIs pack the target tree directly. For a `.tgz`, `add` checks its SHA-256
   against `--sha256` and reads `package/package.json` before writing anything
   (`package-preview-archive-mismatch`, `package-preview-archive-unreadable`). The bytes are
   written (mode `0644`) to `vendor/<slug>/<slug>-preview-<12hex>.tgz` (`@scope/name` becomes
   `scope-name`).
2. **Manifests:** Every manifest declaring the package is updated with the canonical `fileSpec`
   relative path (`file:./vendor/...` at root, `file:../../vendor/...` in nested directories),
   preserving formatting. For `stitchdevkit`, discovery covers root, declared workspaces,
   `scripts/release(s)`, and standalone folders with a `bun.lock` of their own (skipping nested
   manifests shipped inside a publishable package's `files` payload, and folders Git ignores). A
   `package.json` that is neither a workspace member nor has a lockfile beside it, such as a template,
   is not installed by anything: `add` and `retire` leave it as it is and print it as skipped. So is one
   under `fixtures/`, `fixture/` or `__fixtures__/`, with a lockfile or without: a test reads it.
3. **Overrides:** `add` sets `overrides.<name>` to the archive in every install root that resolves
   the package (resolved by workspace membership via `resolveConsumerInstallRoots`, plus any root
   whose `bun.lock` holds a transitive copy). Unrelated `overrides` or `resolutions` entries for
   the package are refused before writing (`package-preview-override-foreign`). After installing
   boundaries deepest first, `bun.lock` is checked to confirm zero stray copies remain
   (`package-preview-mixed`).
   - A package that no manifest declares but a `bun.lock` holds through another package is previewed by its
     override alone, and no declaration is added. So a consumer of `stitchdevkit` alone takes a StitchKit
     archive too: preview StitchKit first and then the `stitchdevkit` archive that asks for its unpublished
     version, and retire them in the opposite order.
   - A package neither declared nor locked is refused (`package-preview-undeclared`), and so is
     `stitchdevkit` without a declaration of its own.
4. **Receipt:** One receipt per package is written (mode `0644`) at
   `.devkit/previews/<slug>.json` (`package-preview/v1`), recording `name`, `version`, `archive`,
   `sha256`, `npmVersion` (the exact npm version before the first preview, or `null`),
   `declaredSpecs` (the original spec of every declaring manifest, omitted if incomplete), `source`
   (`{ commit, dirty }` or `{ kind: "archive" }`), and `installedAt`. Repeating `add` replaces the
   previous `vendor/<slug>/<slug>-preview-*.tgz` in place only after installation and the
   single-copy check succeed, keeping `npmVersion` and `declaredSpecs`. Any write, install, or
   `package-preview-mixed` failure rolls back the snapshotted manifests, lockfiles, archive, and
   receipt (`packages/sdk/src/file-rollback.ts`).

5. **Linter rules:** The rules that depend on the boundaries of a project are files of the project
   (`.devkit/plugins`), so another DevKit leaves those of the one before, and the policy is no longer
   active. After `add` and `retire` of `stitchdevkit` the DevKit just installed writes them again with its
   `quality plugins`, and the command names the files that changed
   (`packages/sdk/src/package-preview-rules.ts`). When it refuses, for example because a new rule is
   neither adopted nor deferred, the package stays in place, the reason is printed and the exit code is 1.
   A project without such a folder gets none.

Leave the archive and receipt uncommitted in `vendor/` and `.devkit/previews/` for a local trial.
Commit `vendor/`, `.devkit/previews/`, the updated manifests, and `bun.lock` only when releasing
the consumer on an unpublished version.

### Verification, doctor, and returning to npm

- `devkit preview [project-root] --json` emits `devkit-preview/v3` (`{ schema, previews }`) and
  exits non-zero when any preview is invalid.
- `inspectConsumerDevkitPreview` (`packages/sdk/src/consumer-devkit-preview.ts`) reads
  `.devkit/previews/stitchdevkit.json`, requires at least one declaring manifest, checks symlink
  safety, archive SHA-256, every declaring manifest's exact canonical `fileSpec`, and each
  declaring manifest's reachable `node_modules/stitchdevkit` installation (walking upward to the
  consumer root for both hoisted and isolated linkers). `verifyInstalledRelease` also verifies the
  tarball's SRI integrity in `bun.lock`.
- Intact previews are admitted by `devkit doctor` (one non-blocking `devkit-preview-active` warning
  for `stitchdevkit`, `package-preview-active` for other packages), `devkit verify --gate`, and
  `assertNoConsumerDevDeliveryForRelease`. `publishDevSdk` prereleases
  (`<major.minor.patch>-dev.s<12hex>`) satisfy SDK dependency pins and peer ranges when their base
  `major.minor.patch` meets the pin or range and the preview is intact; during build-failure
  diagnosis, `programStitchkitRefusal` compares only the base `major.minor.patch` without reading
  `.devkit/previews/` (release guards still enforce intact receipts and archives).
- Tampered or mismatched previews fail closed (`release-devkit-preview-invalid` for `stitchdevkit`,
  `release-package-preview-invalid` for other packages). `devkit verify --signed-release` refuses
  a DevKit preview because its bytes carry no release signature.
- An unreceipted `vendor/stitchdevkit/stitchdevkit-preview-<12hex>.tgz` declared in `package.json`
  (`file-only`, without `.devkit/previews/stitchdevkit.json`) fails `devkit verify` with
  `receipt-layout` and reports a blocking `legacy-preview-form` check in `devkit doctor`; when
  `package.json` pins an exact semver while `bun.lock` or `overrides` resolves a `.tgz`, `devkit
  verify` and `devkit doctor` fail with `npm-lockfile-mismatch`. Both point to
  `devkit preview add <package-dir | archive.tgz> <dir> --confirm` or `devkit consumer-update .`.
- `devkit preview retire <name> [--version <version>] [project-root] --confirm` restores
  `--version` (never below `npmVersion`) or each manifest's saved `declaredSpecs` (refusing with
  `package-preview-retire-version-required` if any pointing manifest lacks a saved spec). With
  `--version`, a manifest that declared `catalog:` (or `catalog:<name>`) before the preview gets it
  back, and the catalog entry in the root manifest of its install boundary takes the version in its
  range form (`^0.146.0` → `^0.147.0`, exact stays exact). A range that names no single version is
  refused with `package-preview-retire-catalog-range` and a version below the one the catalog names
  with `package-preview-retire-downgrade`, before anything is written. It strips
  the preview's `overrides.<name>` without reformatting untouched JSON arrays, installs affected
  boundaries, and removes the archive and receipt only after installation succeeds (rolling back
  manifests and lockfiles on failure). For `stitchdevkit`, `devkit consumer-update .` also retires
  the preview receipt, archive, and `overrides.stitchdevkit` across all install roots when
  switching to a signed npm release.

### Retired forms and migration

`devkit preview try`, `devkit preview restore` (`package-preview-command-removed`),
`dev:deliver --consumer` without `--preview` (`dev-delivery-consumer-preview-required`), and
`dev:restore --consumer` (`dev-delivery-restore-consumer-removed`) are not supported. When a
checkout still contains `.devkit/trials/`, `devkit-trial` catalogs, `.devkit/dev-tarballs/`,
`.devkit/dev-delivery-restore.json`, `.devkit/devkit-preview.json`, or unreceipted
`vendor/stitchdevkit` preview specs, `devkit doctor` reports a blocking `legacy-preview-form` check
and `assertNoConsumerDevDeliveryForRelease` refuses (`release-package-trial-refused`,
`release-dev-delivery-refused`, or `release-devkit-preview-invalid`) with the migration command:

- To keep the archive under `vendor/`: `devkit preview add <legacy-archive.tgz> --confirm`.
- To return to npm directly: `devkit preview retire <name> [--version <version>] --confirm` (or
  `devkit consumer-update .` for `stitchdevkit`).

Both commands preserve original pins when readable, strip `devkit-trial` entries (and prune empty or
malformed `devkit-trial` catalogs) from `catalogs` and `workspaces.catalogs`, remove matching
top-level `overrides`/`resolutions`, delete only the migrated package's retired files (leaving
sibling packages intact), and remove matching entries from the `# stitchdevkit-dev-delivery` block
in `.git/info/exclude` only after installation succeeds. Orphaned empty/malformed `devkit-trial`
keys, symlinked legacy directories, and manual nested `overrides` selectors are reported directly
with their exact path to remove.

## End-to-end production release from a working tree

An application can release to production on an unreleased StitchDevKit working tree without
publishing a DevKit release first. A commit-ready preview carries the SDK inside the application;
`dev:deliver --local` or `--ssh` carries the node CLI, resident services, and (when declared on
Linux) `devkit-switch` built from the same tree. Note that `--preview` and `--local`/`--ssh` are
run as separate commands.

### 1. Put a commit-ready preview in the application checkout

From `<app-dir>` (dry-run without `--confirm` first if desired):

```bash
devkit preview add <devkit-checkout>/packages/sdk . --confirm
```

To install the same single-packed working tree across several consumer checkouts from the
StitchDevKit checkout (with the active `verify`/`gate` queue guard), run
`bun run dev:deliver --consumer <app-dir>... --preview --confirm`.

Then, inside `<app-dir>`:

1. Check the checkout with `devkit doctor` (expect only the non-blocking `devkit-preview-active`
   warning; `devkit verify --signed-release` intentionally refuses a preview).
2. If the application uses `productRelease`, run `devkit verify --gate .` (and `devkit check` to
   validate release notes before deploying).
3. Commit `vendor/stitchdevkit/stitchdevkit-preview-*.tgz`, `.devkit/previews/stitchdevkit.json`,
   and the updated `package.json` / `bun.lock` files so the release tree is clean.

### 2. Declare `devkit-switch` on the target node (Linux `zero-downtime` only)

Skip this step for `disruptive` releases or when the setting `traffic-switch` is
already present on the node. Otherwise write it on the target node (mode `0644`, picking a free
loopback port):

```json
{ "schema": "node-traffic-switch/v1", "listen": "127.0.0.1:8080" }
```

Optional fields (`controlGroup`, `shutdownTimeoutMs`, `targetNetworks`) are documented in
[`traffic-switch.md`](./traffic-switch.md#node-installation). Creating the file before step 3 lets
`dev:deliver` build and start the switch in the same pass. If you add or remove the file later
while a dev build is active, re-run step 3 — do not run `devkit update`, which is held on a dev
build.

### 3. Deliver the working tree to the target node

From the StitchDevKit working tree, dry-run first and then apply (pass `--allow-production`
whenever the node profile declares `environment: "production"`; replace `--ssh <node-alias>` with
`--local` when delivering to the current host):

```bash
bun run dev:deliver --ssh <node-alias> --allow-production
bun run dev:deliver --ssh <node-alias> --allow-production --confirm
```

Wait for completion and verify the node:

```bash
bun run dev:status --ssh <node-alias>
```

Expect `selfVerification: "verified"`, `installedVersion` equal to the tree's `package.json`
version (`<version>`), `devBuild.generationName` equal to `<version>-dev.<12hex>`, and
`hold.reason` naming the active dev build.

When a Linux node sets `traffic-switch`, `dev:deliver` probes the target
node's OS and architecture, compiles `devkit-switch-<version>-linux-<arch>` from `traffic-switch/`
on the controller host using the pinned Go toolchain (including `linux/arm64` cross-compilation),
transfers it to the node, hands it to `apps-install`, and checks after installation that the
binary digest, rendered systemd units, and active sockets match. On the target node you can also
confirm the running switch with `devkit apps doctor` or:

```bash
curl --unix-socket /run/devkit-switch/control.sock http://switch/v1/status
```

Because `devkit-switch` is compiled with `-X main.version=<version>`, `status.version` matches
`devkit status`'s `installedVersion` and `devkit apps doctor` stays free of `version-differs`.
Replacing an existing switch with unchanged systemd units performs a socket-handover reload and
observes the successor for 5 s (`traffic-switch.md`). Any uncommitted edit under `traffic-switch/`
changes the binary bytes and triggers a fresh reload even when `<version>` stays the same.

### 4. Verify routing and deploy the application

If this is the first time placing a project-owned nginx virtual host behind `devkit-switch` (no
node domain grant), follow [`traffic-switch-migration-playbook.md`](./traffic-switch-migration-playbook.md):

1. Release once (`devkit deploy -e production`, the declaration unchanged): a `zero-downtime`
   release restarts once while nginx bypasses the switch, so `devkit-switch` registers the
   routed services on their canonical ports and `catalog.json` records the deployment.
2. Point the nginx vhost's `proxy_pass` at `http://127.0.0.1:8080` (keeping `proxy_http_version 1.1`
   and `proxy_set_header Host $host`), then run `nginx -t && systemctl reload nginx`.
3. Release again: the next `zero-downtime` release moves through the switch without interruption.

From `<app-dir>`, ask the node before deploying:

```bash
devkit explain -e production --node
```

Expect `trafficSwitching.node` to be `status: "answering"` with `version` equal to `<version>`,
`throughSwitch: true` for every routed role, `release: "moves-through-switch"` (or
`"pauses-through-switch"` for `singleInstance`-only roles), and `refusal: null`. If the node is
running a dev build and refuses with `traffic-switch-not-installed`, the refusal points to step 2
and `bun run dev:deliver` rather than `devkit update`.

Deploy:

```bash
devkit deploy -e production
```

If an activation or verification fails after leaving or restoring the previous generation serving
(for example `candidate-unhealthy` before switching traffic, or after automatic rollback),
`devkit deploy` prints `Next: devkit deploy` (with `-e <env>` outside `production`) instead of
`Next: devkit rollback`.

### 5. Iterate on a DevKit fix

If the release exposes a bug in StitchDevKit, fix it in the StitchDevKit working tree and repeat:

1. Refresh the consumer preview (`devkit preview add <devkit-checkout>/packages/sdk <app-dir> --confirm`
   — keeps the original `npmVersion` and `declaredSpecs` and replaces the earlier tarball) and
   commit the updated files.
2. Re-deliver the node (`bun run dev:deliver --ssh <node-alias> --allow-production --confirm` —
   replaces the previous `-dev.<hash>` slot and reloads `devkit-switch` whenever its bytes or
   units changed). If only SDK code that runs inside the application changed, step 1 alone suffices;
   if node services or `traffic-switch/` changed, run step 2 as well.
3. Re-run `devkit deploy -e production`.

### 6. Return to npm and signed releases (or roll back early)

Once `<version>` is published to GitHub Releases and npm:

1. In `<app-dir>`, switch back to npm and commit the change (this pins `<version>`, verifies the
   signed archive, deletes the preview archive and `.devkit/previews/stitchdevkit.json`, strips
   `overrides.stitchdevkit`, and runs `bun install`):

   ```bash
   devkit consumer-update . --version <version>
   ```

   Confirm with `devkit doctor` and `devkit verify --signed-release`, commit, and deploy as usual.
2. From the StitchDevKit working tree, restore each node to the signed release:

   ```bash
   bun run dev:restore --ssh <node-alias> --confirm
   ```

   This lifts the automatic dev hold (keeping any pre-existing manual hold), runs signed
   `devkit update --json` to install the latest signed release and its signed `devkit-switch`,
   removes `dev-build.json` and `*-dev.*` slots, and verifies that a declared switch answers with
   the restored version. Verify with `bun run dev:status --ssh <node-alias>` (`devBuild: null`,
   `selfVerification: "verified"`).

To roll back a node **before** `<version>` is published, run `bun run dev:restore --ssh <node-alias> --confirm`
(which returns the node and any declared `devkit-switch` to the latest published release, such as
the previous minor version; wait until `<version>` is published if the node must stay on `<version>`
features). To remove `devkit-switch` as well when leaving a node that should not run it, run
`devkit settings traffic-switch --reset --why "…"` on the node before running `dev:restore` — the restore
disables and removes the switch units and binary (keeping systemd's state directory) and checks that none remain. In `<app-dir>`, run `devkit preview retire stitchdevkit --confirm`
(which restores `declaredSpecs`, strips `overrides.stitchdevkit`, runs `bun install`, and removes
the archive and `.devkit/previews/stitchdevkit.json`), then commit.

## Verification boundary: fast dev cycle vs full release

| Check | Fast dev cycle (`dev:deliver`) | Full release (`bun run release`) |
|---|---|---|
| Cold SDK typecheck (`bun run --cwd packages/sdk check`) | Required (runs before packing unless `--no-check`) | Required |
| Targeted unit/integration tests for edited area + live host check | Required | Required |
| Full snapshot gate (`bun run gates` + coverage floors + native/runtime lanes) | Not run per edit | Mandatory once before tagging |
| Signed GitHub Release (`SHA256SUMS.sig`, optional `release-keys.json.sig`) and npm OIDC | Never | Mandatory for client & external delivery |
