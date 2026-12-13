---
title: Fast reversible dev delivery from a working tree
description: Iterating on StitchDevKit changes directly on inner nodes and consumers without full release gates, tags, npm OIDC or GitHub Releases, with strict isolation from outer nodes and clean rollback.
type: architecture
status: active
created: 2026-12-01 20:35 +08:00
updated: 2026-12-12 22:10 +04:00
---

# Fast reversible dev delivery

Releases are savepoints and the only delivery channel for outer nodes. For rapid
iteration on inner nodes and local consumer checkouts, StitchDevKit provides a separate, reversible
working-tree delivery loop that skips the full 10-minute gate suite, Git tags, npm OIDC and GitHub
Releases while preserving strict isolation and verifiable rollback.

## Delivered layers

| Layer | Command | What is built and installed |
|---|---|---|
| Local or remote node surface / CLI | `bun run dev:deliver --local --confirm` or `--ssh <alias> --confirm` | Packs `packages/sdk` from the working tree, computes a SHA-256 `buildHash`, compiles into a dedicated `<libraryRoot>/<version>-dev.<shortHash>` generation slot (leaving the signed `<libraryRoot>/<version>` directory untouched), records `<stateRoot>/dev-build.json`, places an automatic update hold (when no manual hold existed), and verifies the active `buildHash` via `devkit status --json` |
| Local consumer SDK | `bun run dev:deliver --consumer <dir> --confirm` | Refuses delivering into a nested directory already covered by an active ancestor backup (`dev-delivery-nested-consumer-already-managed`), backs up root, workspace, and standalone `package.json` manifests and boundary `bun.lock` files into `<dir>/.devkit/dev-delivery-restore.json`, hides the temporary `.devkit/dev-*` artifacts via a reversible `# stitchdevkit-dev-delivery` block in local `.git/info/exclude`, installs the packed working-tree tarball into `<dir>/.devkit/dev-tarballs/stitchdevkit-dev-<12hex>.tgz`, and runs `bun install` deepest-first across nested standalone boundaries before the consumer root |
| Read-only status | `bun run dev:status [--local]` / `devkit status --json` | Surfaces `devBuild` (`node-dev-delivery/v1`: `buildHash`, `generationName`, `previousReleaseVersion`, `holdCreatedByDevDelivery`) alongside `installedVersion` and `hold` |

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

## Isolation from outer nodes and signed-update authority

- **Unsigned by construction:** tree dev builds never receive an Ed25519 release signature, never
  touch `SHA256SUMS.sig`, `release-keys.json`, npm registries or GitHub Releases, and cannot satisfy
  `contrib/install.sh` or `devkit update`.
- **Inner nodes only:** the machine's zone is read from its shared zone mark
  `<targetRoot>/etc/stitch/zone`, one word, `inner` or `outer` (`readNodeZone`,
  `packages/sdk/release/src/node/zone.ts`). An inner node is a machine only its owner enters; an outer
  node is one others enter too. The zone is assigned by the owner and written onto the machine when it
  joins the fleet, so DevKit keeps no marker of its own. `outer` refuses `dev:deliver`
  (`dev-delivery-outer-node-refused`) even when `--allow-production` is passed, and so does a machine
  without a zone or with a mark that is not exactly one of the two words (`node-zone-missing`,
  `node-zone-invalid`, `node-zone-unreadable`): a default would make an outer node inner.
- **Production guardrail:** an inner node whose profile declares `environment: "production"` refuses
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
   even when `installedVersion === targetVersion`, restoring commands, `controller.json`, node plane
   and the resident service atomically.
4. Removes `<stateRoot>/dev-build.json` and all `*-dev.*` generation directories, leaving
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
  services) stay the node's installed version; those are tried on inner nodes with `--local` or
  `--ssh`.
- **Not a dev delivery beside it.** A boundary carries one working-tree DevKit at a time: a dev
  backup beside a preview receipt is refused, and a preview is declared once, at the consumer root.

### Previews of other family packages

Any other package a consumer installs from npm is previewed the same way from the consumer's side
(`packages/sdk/src/package-preview.ts`):

```bash
devkit preview add <package-dir> [project-root] --confirm      # pack the tree into the consumer
devkit preview [project-root] [--json]                         # what the consumer holds
devkit preview retire <name> --version <version> --confirm     # back to npm once it is published
```

`add` runs `bun pm pack` in the package directory, so the package's own `prepack` builds what it
publishes, writes the archive as `vendor/<slug>/<slug>-preview-<12hex>.tgz` (`@scope/name` → `scope-name`),
points every manifest that declares the package at it (root, workspace members, a release runner) and
writes `.devkit/previews/<slug>.json` (`package-preview/v1`: name, version, archive, SHA-256, the npm
version before the first preview, source commit).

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
the one before the preview, takes the preview's `overrides` entries out, and removes the archive and
the receipt.

The SDK checks (`devkit doctor`, the plan and install of a consumer update, `--align`) take the
preview's pin of a package the SDK installs at an exact version: an `overrides` entry or a declaration
that points at the archive of an intact preview whose version is at least the SDK's is the preview,
not a force, and is never offered for removal. Any other spec is still refused as
`devkit-sdk-dependency-override`, and the refusal says why when a preview of the package exists: the
spec is not its archive, the preview is not intact (its bytes changed, or a lockfile resolves a second
build of the version), or its version is below the SDK's.
DevKit itself is refused there (`package-preview-devkit-refused`): its preview is the one above.

## Verification boundary: fast dev cycle vs full release

| Check | Fast dev cycle (`dev:deliver`) | Full release (`bun run release`) |
|---|---|---|
| Cold SDK typecheck (`bun run --cwd packages/sdk check`) | Required (runs before packing unless `--no-check`) | Required |
| Targeted unit/integration tests for edited area + live host check | Required | Required |
| Full snapshot gate (`bun run gates` + coverage floors + native/runtime lanes) | Not run per edit | Mandatory once before tagging |
| Signed GitHub Release (`SHA256SUMS.sig`, optional `release-keys.json.sig`) and npm OIDC | Never | Mandatory for client & external delivery |
