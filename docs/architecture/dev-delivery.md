---
title: Fast reversible dev delivery from a working tree
description: Iterating on StitchDevKit changes directly on fleet nodes and consumers without full release gates, tags, npm OIDC or GitHub Releases, with zone-mark guardrails and clean rollback.
type: architecture
status: active
created: 2026-12-01 20:35 +08:00
updated: 2026-12-17 09:44 +04:00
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
| Local or remote node surface / CLI (and `devkit-switch` on Linux) | `bun run dev:deliver --local --confirm` or `--ssh <alias> --confirm` | Packs `packages/sdk` from the working tree, computes a SHA-256 `buildHash`, compiles into a dedicated `<libraryRoot>/<version>-dev.<shortHash>` generation slot (leaving the signed `<libraryRoot>/<version>` directory untouched), records `<stateRoot>/dev-build.json`, places an automatic update hold (when no manual hold existed), and verifies the active `buildHash` via `devkit status --json`. On Linux, when `/etc/stitchdevkit/traffic-switch.json` is present, builds `devkit-switch-<version>-linux-<arch>` from `traffic-switch/` (matching the target node's architecture via the pinned Go toolchain, cached once per architecture per run), passes it to `apps-install` (`--traffic-switch-asset` / `--traffic-switch-sha256`), and reconciles the running switch (or removes its units and binary when the declaration is absent), failing with `dev-delivery-traffic-switch-failed` if the switch refused or remains drifted (after recording `dev-build.json` so `dev:restore` stays available) |
| Local consumer SDK | `bun run dev:deliver --consumer <dir> --confirm` (the same trial as `devkit preview try <archive>`, see [Trying a family package in a consumer](#trying-a-family-package-in-a-consumer)) | Refuses delivering into a nested directory already covered by an active ancestor backup (`dev-delivery-nested-consumer-already-managed`), backs up root, workspace, and standalone `package.json` manifests and boundary `bun.lock` files into `<dir>/.devkit/dev-delivery-restore.json`, hides the temporary `.devkit/dev-*` artifacts via a reversible `# stitchdevkit-dev-delivery` block in local `.git/info/exclude`, installs the packed working-tree tarball into `<dir>/.devkit/dev-tarballs/stitchdevkit-dev-<12hex>.tgz`, and runs `bun install` deepest-first across nested standalone boundaries before the consumer root |
| Read-only status | `bun run dev:status [--local] [--consumer <dir>...]` / `devkit status --json` | Surfaces `devBuild` (`node-dev-delivery/v1`: `buildHash`, `generationName`, `previousReleaseVersion`, `holdCreatedByDevDelivery`) alongside `installedVersion` and `hold`; for each `--consumer`, the trials and previews it holds (`target: consumer`, `trials`, `previews`) |

Before packing, the SDK sets executable files to `0755` and all other files to `0644`. This includes
generated files, bundled dependencies and files restored from the build cache. The archive hash
therefore preserves the executable bit across hosts with different umasks.

Without `--confirm`, `dev:deliver` and `dev:restore` perform a read-only dry-run and modify nothing.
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
  `contrib/install.sh` or `devkit update`.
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
bun run dev:restore --consumer <dir> --confirm
```

1. Releases the update hold only when `holdCreatedByDevDelivery` is `true`.
2. Verifies the recorded `previousBinarySha256` against `<libraryRoot>/<previousReleaseVersion>/stitchdevkit-node`
   when present on disk.
3. Runs the canonical signed `devkit update` flow — both `github-releases` and `signed-origin`
   updaters detect an active `dev-build.json` or `current -> *-dev.*` generation and force reinstallation
   even when `installedVersion === targetVersion`, restoring commands, `controller.json`, node plane,
   the resident service and — on Linux via GitHub Releases — the declared `devkit-switch` binary
   from that signed release (or removing `devkit-switch` units and binary when
   `/etc/stitchdevkit/traffic-switch.json` has been removed).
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

For a consumer checkout, `dev:restore --consumer <dir> --confirm` restores every backed-up
manifest (`package.json`, workspace and standalone manifests) and boundary `bun.lock` — restoring
unmodified manifests byte-for-byte while preserving live edits (such as script changes) made while
the dev build was active by reverting only the `stitchdevkit` pin — removes `.devkit/dev-tarballs`,
`.devkit/dev-delivery-restore.json`, and the reversible `# stitchdevkit-dev-delivery` block from
`.git/info/exclude`, and runs `bun install` deepest-first across each restored boundary (using
`--frozen-lockfile` whenever lockfile-relevant dependency fields match the backup). Re-running
`dev:deliver --consumer <dir> --confirm` while a dev build is already active preserves the original
pre-dev backups, updates the active `buildHash`, and prunes stale tarballs from
`.devkit/dev-tarballs/`.

### Consumer verification and release isolation

The shared verifier (`packages/sdk/src/consumer-dev-delivery.ts`,
`packages/sdk/src/consumer-dev-delivery-spec.ts`) admits an active consumer dev-delivery build inside
`verifyInstalledRelease`, `verifyInstalledConsumerRelease`, `devkit doctor`, `devkit verify --gate`,
read-only `devkit consumer-update --check`, and dual-install runner delegation only when every
condition holds together:

- `package.json` declares the exact canonical `file:.devkit/dev-tarballs/stitchdevkit-dev-<12hex>.tgz`
  spec (and any aligned child workspace or standalone boundary matches the same `buildHash` and
  version);
- `.devkit/dev-delivery-restore.json` parses under `consumer-dev-delivery-backup/v1`, its
  `buildHash` prefix matches the tarball filename, and its backed-up `packageJson` pinned an exact
  npm semantic version;
- the regular `.tgz` archive exists on disk and its SHA-512 SRI integrity matches `bun.lock`;
- `node_modules/stitchdevkit/package.json` resolves inside the consumer root and matches the
  dev-delivery version.

Under an active verified dev-delivery build, `devkit doctor` runs all checks normally, exits `0`
when all blocking checks pass, and emits a non-blocking warning (`dev-delivery-active`) reminding
the operator to run `dev:restore` before release. Any ordinary `file:` archive without a matching
backup, any tampered or mismatched backup/tarball/lockfile, `devkit verify --signed-release`,
mutating `devkit consumer-update`, and every release shipping path (`devkit check`,
`runLocalReleaseCheck`, `runPreDeployChecks`, `deploy prepare`, `devkit deploy`, `devkit bundle`)
fail closed (`release-dev-delivery-refused` / `consumer-update-dev-delivery-active`).

## Releasing consumers with a DevKit preview

A temporary delivery proves a working tree on a checkout; it cannot be released, so a DevKit change
used to meet the projects that release with it only after DevKit had published it. A defect found
then is found in a public release. A preview turns the order round: the consumers release with the
candidate first, and DevKit publishes the version they proved.

```bash
bun run dev:deliver --consumer <dir> [--consumer <dir>...] --preview --confirm
```

1. Packs the working tree exactly as `dev:deliver` does (`packWorkingTreeDevBuild`, cold typecheck
   unless `--no-check`) and writes the archive into the consumer as
   `vendor/stitchdevkit/stitchdevkit-preview-<12hex>.tgz`, removing any earlier preview archive there.
   The archive lives under `vendor/`, so it is committed with the consumer and travels in its
   release tree like any vendored archive.
2. Points every manifest that pins DevKit at it (`file:vendor/stitchdevkit/…`, editing only that
   spec, so the manifest keeps its formatting) and installs each boundary.
3. Writes `.devkit/devkit-preview.json` (`consumer-devkit-preview/v1`): the version the tree declared,
   `buildHash` (SHA-256 of the archive), `npmVersion` (the pin before the preview, kept across
   repeated previews), and `source` (the DevKit commit and whether the tree carried changes beyond it).

The consumer commits these files and releases as usual. Every verifier reads the preview as the
active delivery of kind `preview` (`inspectConsumerDevkitPreview`,
`packages/sdk/src/consumer-devkit-preview.ts`): the receipt parses, the root manifest's one DevKit
spec is the archive the receipt names, the archive's SHA-256 is `buildHash`, `bun.lock` records its
integrity and `node_modules/stitchdevkit` is that version. `devkit doctor` says
`devkit-preview-active` as a non-blocking warning naming the command back to npm. The release paths
(`assertNoConsumerDevDeliveryForRelease`) admit an intact preview and refuse one that is not
(`release-devkit-preview-invalid`), and refuse a preview archive pinned without its receipt.

An archive put in some other way — an `overrides` entry or a `file:` spec pointing at a packed tree,
with the manifest still pinning the npm version — is not a preview: nothing records which tree it was
packed from, so no verifier can say what its bytes are. `devkit verify` and `devkit doctor` refuse it as
`npm-lockfile-mismatch`, and the refusal names the preview form (`.devkit/devkit-preview.json`, `bun run
dev:deliver --consumer <dir> --preview --confirm`) rather than only the npm version it expected.

Once DevKit publishes the version, `devkit consumer-update . --version <version>` pins it from npm,
verifies the signed archive npm serves, and retires the receipt and the preview archive in the same
transaction. `devkit verify --signed-release` refuses a preview: its bytes are not the signed ones.

What a preview is not:

- **Not the published bytes.** The signed release is built and signed apart from it, so the receipt
  names the source commit, and only the npm version is the release.
- **Not a node update.** The archive reaches the node inside the consumer's release, so it carries
  what the consumer's release runs there (the runner, the engine, the declaration expansion).
  DevKit services installed on the node itself (`node-read-service`, the observation and owner
  services, and `devkit-switch`) stay the node's installed version; those are tried on fleet nodes
  with `--local` or `--ssh`.
- **Not a dev delivery beside it.** A boundary carries one working-tree DevKit at a time: a dev
  backup beside a preview receipt is refused, and a preview is declared once, at the consumer root.

### Trying a family package in a consumer

The owner of a family library puts its working tree into a consumer for a trial that never enters
the consumer's commits, and gives the consumer back exactly as it was
(`packages/sdk/src/package-trial.ts`, one mechanism in `packages/sdk/src/consumer-trial/`):

```bash
devkit preview try <package-dir | archive.tgz> [project-root] [--sha256 <hex>] --confirm
devkit preview [project-root] [--json]          # trials and previews, with the archive's SHA-256
devkit preview restore [project-root] --confirm # every manifest and lockfile byte for byte
```

`try` packs the tree with `bun pm pack` (its own `prepack` builds it), or takes an archive the
owner already built and checked, refused unless its SHA-256 is the one `--sha256` names
(`package-trial-archive-mismatch`). The owner's archive is the one `publishDevSdk` of
`stitchdevkit/dev-sdk` keeps, packed under its dev version by `restampArchiveVersion`, so the
consumer shows which build it holds. It writes the archive and a receipt (`package-trial/v1`) under
`.devkit/trials/`, adds that directory to the checkout's `.git/info/exclude`, points every manifest
that declares the package at the archive (a root that does not declare it is left alone), and
installs every boundary. The receipt keeps the bytes of every manifest it rewrites, the root
manifest and every boundary lockfile, taken at the first trial and kept through later builds. No
`overrides` is written, so the copy DevKit itself depends on stays the one DevKit published.

The archive is an install input. The manifests and lockfiles point at it by a relative `file:` path
and Git never holds it, so wherever the checkout installs — a remote stand it is synced to, a
container build context, a CI job — `.devkit/trials/` (for DevKit's own trial,
`.devkit/dev-tarballs/`) travels with the checkout; a copy without it fails `bun install` with
`ENOENT`, and a CI checkout from Git never has it. `try` and the state of `devkit preview` say so for
each trial:

```text
✓ trying <name> <version> (<sha12>) in <manifests>; give it back with devkit preview restore --confirm
  the archive .devkit/trials/<slug>-<sha12>.tgz is an install input: carry it wherever this checkout installs (a remote stand, a container, CI)
```

`--json` carries the same sentence as `installInput` beside `archive`, and so do the `trials` of
`bun run dev:status --consumer <dir>`. DevKit itself moves no consumer checkout to install it
somewhere else, so nothing of its own leaves the archive behind: `try` and `dev:deliver --consumer`
install the checkout where it lies, a DEV stand runs its `wake.install` in its own project root
(`node-dev-stand wake`), `dev:deliver --local` and `--ssh` carry DevKit to a node and not a
consumer, and every release path refuses while a trial stands. A sync, an image build or a CI job
that moves the checkout carries the directory itself.

While a trial stands, `git status` shows only the manifests and lockfiles it changed, the release
paths refuse with `release-package-trial-refused`, and a trial of a second package is refused
(`package-trial-busy`). `restore` writes every original byte back, keeps an edit made meanwhile that
is not the trial's, removes `.devkit/trials/` and its exclude entry, and installs again, frozen where
a lockfile is the original one. DevKit is tried the same way from its archive: `try` hands it to the
same mechanism `bun run dev:deliver --consumer` uses, which keeps `.devkit/dev-delivery-restore.json`
because the checks of an installed DevKit read it; a DevKit checkout itself is packed with
`dev:deliver` (`package-trial-devkit-tree`).

### Previews of other family packages

Any other package a consumer installs from npm is previewed the same way from the consumer's side
(`packages/sdk/src/package-preview-add.ts`, `packages/sdk/src/package-preview.ts`):

```bash
devkit preview add <package-dir> [project-root] --confirm      # pack the tree into the consumer
devkit preview add <archive.tgz> [project-root] --sha256 <hex> --confirm   # an archive its owner handed over
devkit preview [project-root] [--json]                         # what the consumer holds
devkit preview retire <name> [--version <version>] --confirm   # back to npm once it is published
```

`add` runs `bun pm pack` in the package directory, so the package's own `prepack` builds what it
publishes, writes the archive as `vendor/<slug>/<slug>-preview-<12hex>.tgz` (`@scope/name` → `scope-name`),
points every manifest that declares the package at it (root, workspace members, a release runner) and
writes `.devkit/previews/<slug>.json` (`package-preview/v1`: name, version, archive, SHA-256, the npm
version before the first preview, and the source: the commit the tree stood on, or `{ "kind": "archive" }`).

A package whose tree is on another machine, or whose published archive a script of its repository
assembles rather than `bun pm pack` of the root, is previewed from the archive its owner built:
`add <archive.tgz>` reads the name and version from the archive's own `package/package.json`, checks
the bytes against `--sha256` first, and writes nothing of the consumer before both are proved
(`package-preview-archive-mismatch`, `package-preview-archive-unreadable`). The archive is read the
same way by `try` (`packages/sdk/src/package-archive.ts`).

A member that takes the package from the workspace catalog (`"catalog:"`) is pointed at the archive
like any other declaration, and `retire` without `--version` gives `"catalog:"` back; the catalog
entry itself is never written.

A package the consumer also reaches through another one (StitchKit through the SDK, at the exact
npm version the SDK names) would otherwise install twice, the preview and the registry build under
the same version. So `add` also points `overrides.<name>` at the archive in the manifest of every
install root that resolves the package (`packages/sdk/src/package-preview-pins.ts`): the root, and a
release runner with its own `bun.lock`, whether it declares the package or holds it only through
another. An `overrides` or `resolutions` entry for the package that is not the preview's own is
refused by name before anything is written (`package-preview-override-foreign`), and an install that
still leaves another copy stops the command (`package-preview-mixed`).

`devkit doctor` says `package-preview-active` for each preview and fails `package-preview-invalid`
when an archive or the root pin disagrees with its receipt, or when a lockfile of an install root
resolves a copy of the package to anything but the archive, whatever its version; the release paths
refuse that with `release-package-preview-invalid`. `retire` pins the published version, never below
the one before the preview, or without `--version` the spec each manifest held before the first
preview (kept in the receipt as `declaredSpecs`, so `^0.145.1` comes back as `^0.145.1`), takes the
preview's `overrides` entries out, and removes the archive and the receipt. A preview pins DevKit's
own copy of the package too, because the SDK checks ask for one copy per consumer; a trial does not.

The SDK checks (`devkit doctor`, the plan and install of a consumer update, `--align`) take the
preview's pin of a package the SDK installs at an exact version: an `overrides` entry or a declaration
that points at the archive of an intact preview whose version is at least the SDK's is the preview,
not a force, and is never offered for removal. Any other spec is still refused as
`devkit-sdk-dependency-override`, and the refusal says why when a preview of the package exists: the
spec is not its archive, the preview is not intact (its bytes changed, or a lockfile resolves a second
build of the version), or its version is below the SDK's.
DevKit itself is refused there (`package-preview-devkit-refused`): its preview is the one above.

## End-to-end production release from a working tree

An application can release to production on an unreleased StitchDevKit working tree without
publishing a DevKit release first. A commit-ready preview carries the SDK inside the application;
`dev:deliver --local` or `--ssh` carries the node CLI, resident services, and (when declared on
Linux) `devkit-switch` built from the same tree. Note that `--preview` and `--local`/`--ssh` are
run as separate commands.

### 1. Put a commit-ready preview in the application checkout

From the StitchDevKit working tree (dry-run without `--confirm` first if desired):

```bash
bun run dev:deliver --consumer <app-dir> --preview --confirm
```

Do not omit `--preview`: a plain `--consumer` install is temporary and every release path refuses
it with `release-dev-delivery-refused`.

Then, inside `<app-dir>`:

1. Check the checkout with `devkit doctor` (expect only the non-blocking `devkit-preview-active`
   warning; `devkit verify --signed-release` intentionally refuses a preview).
2. If the application uses `productRelease`, run `devkit verify --gate .` (and `devkit check` to
   validate release notes before deploying).
3. Commit `vendor/stitchdevkit/stitchdevkit-preview-*.tgz`, `.devkit/devkit-preview.json`, and the
   updated `package.json` / `bun.lock` files so the release tree is clean.

### 2. Declare `devkit-switch` on the target node (Linux `zero-downtime` only)

Skip this step for `disruptive` releases or when `/etc/stitchdevkit/traffic-switch.json` is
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

When `/etc/stitchdevkit/traffic-switch.json` is present on Linux, `dev:deliver` probes the target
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

1. Refresh the consumer preview (`bun run dev:deliver --consumer <app-dir> --preview --confirm` —
   keeps the original `npmVersion` and replaces the earlier tarball) and commit the updated files.
2. Re-deliver the node (`bun run dev:deliver --ssh <node-alias> --allow-production --confirm` —
   replaces the previous `-dev.<hash>` slot and reloads `devkit-switch` whenever its bytes or
   units changed). If only SDK code that runs inside the application changed, step 1 alone suffices;
   if node services or `traffic-switch/` changed, run step 2 as well.
3. Re-run `devkit deploy -e production`.

### 6. Return to npm and signed releases (or roll back early)

Once `<version>` is published to GitHub Releases and npm:

1. In `<app-dir>`, switch back to npm and commit the change (this pins `<version>`, verifies the
   signed archive, deletes the preview archive and `.devkit/devkit-preview.json`, and runs
   `bun install`):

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
features). To remove `devkit-switch` as well when leaving a node that should not run it, delete
`/etc/stitchdevkit/traffic-switch.json` on the node before running `dev:restore` — the restore
disables and removes the switch units and binary (keeping systemd's state directory) and checks
that none remain. In `<app-dir>`, revert the preview commit (or replace the preview pin with
`npmVersion` from `.devkit/devkit-preview.json`, remove `vendor/stitchdevkit/stitchdevkit-preview-*.tgz`
and `.devkit/devkit-preview.json`, run `bun install`, and commit).

## Verification boundary: fast dev cycle vs full release

| Check | Fast dev cycle (`dev:deliver`) | Full release (`bun run release`) |
|---|---|---|
| Cold SDK typecheck (`bun run --cwd packages/sdk check`) | Required (runs before packing unless `--no-check`) | Required |
| Targeted unit/integration tests for edited area + live host check | Required | Required |
| Full snapshot gate (`bun run gates` + coverage floors + native/runtime lanes) | Not run per edit | Mandatory once before tagging |
| Signed GitHub Release (`SHA256SUMS.sig`, optional `release-keys.json.sig`) and npm OIDC | Never | Mandatory for client & external delivery |
