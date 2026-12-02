---
title: Fast reversible dev delivery from a working tree
description: Iterating on StitchDevKit changes directly on owned hosts and consumers without full release gates, tags, npm OIDC or GitHub Releases, with strict isolation from client nodes and clean rollback.
type: architecture
status: active
created: 2026-12-01 20:35 +08:00
updated: 2026-12-02 00:08 +08:00
---

# Fast reversible dev delivery

Releases are savepoints and the only delivery channel for external and client hosts. For rapid
iteration on owned hosts and local consumer checkouts, StitchDevKit provides a separate, reversible
working-tree delivery loop that skips the full 10-minute gate suite, Git tags, npm OIDC and GitHub
Releases while preserving strict isolation and verifiable rollback.

## Delivered layers

| Layer | Command | What is built and installed |
|---|---|---|
| Local or remote node surface / CLI | `bun run dev:deliver --local --confirm` or `--ssh <alias> --confirm` | Packs `packages/sdk` from the working tree, computes a SHA-256 `buildHash`, compiles into a dedicated `<libraryRoot>/<version>-dev.<shortHash>` generation slot (leaving the signed `<libraryRoot>/<version>` directory untouched), records `<stateRoot>/dev-build.json`, places an automatic update hold (when no manual hold existed), and verifies the active `buildHash` via `devkit status --json` |
| Local consumer SDK | `bun run dev:deliver --consumer <dir> --confirm` | Backs up `package.json` and `bun.lock` into `<dir>/.devkit/dev-delivery-restore.json` and installs the packed working-tree tarball locally for live testing |
| Read-only status | `bun run dev:status [--local]` / `devkit status --json` | Surfaces `devBuild` (`node-dev-delivery/v1`: `buildHash`, `generationName`, `previousReleaseVersion`, `holdCreatedByDevDelivery`) alongside `installedVersion` and `hold` |

Without `--confirm`, `dev:deliver` and `dev:restore` perform a read-only dry-run and modify nothing.
For `--ssh <alias>`, a dry-run copies only the bundled remote runner (not the tarball) into a
temporary staging directory on the host, runs the same read-only guards as `--confirm`
(`client-node` marker, `production` profile guardrail, and `dev-build.json` readability), reports
either `dry-run`/`already-release` or the exact refusal, writes nothing outside staging, and removes
the staging directory on exit.

## Isolation from client nodes and signed-update authority

- **Unsigned by construction:** tree dev builds never receive an Ed25519 release signature, never
  touch `SHA256SUMS.sig`, `release-keys.json`, npm registries or GitHub Releases, and cannot satisfy
  `contrib/install.sh` or `devkit update`.
- **Client-node hard stop:** presence of a separate marker file `<targetRoot>/etc/stitchdevkit/client-node`
  or `<stateRoot>/client-node` unconditionally refuses `dev:deliver` (`dev-delivery-client-node-refused`),
  even when `--allow-production` is passed.
- **Production guardrail:** a host whose profile declares `environment: "production"` refuses
  `dev:deliver` unless both `--confirm` and `--allow-production` are explicitly passed (only for
  owned non-client hosts).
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

For a consumer checkout, `dev:restore --consumer <dir> --confirm` restores the backed-up
`package.json` and `bun.lock`, removes `.devkit/dev-tarballs` and `.devkit/dev-delivery-restore.json`,
and runs `bun install --frozen-lockfile`.

## Verification boundary: fast dev cycle vs full release

| Check | Fast dev cycle (`dev:deliver`) | Full release (`bun run release`) |
|---|---|---|
| Cold SDK typecheck (`bun run --cwd packages/sdk check`) | Required (runs before packing unless `--no-check`) | Required |
| Targeted unit/integration tests for edited area + live host check | Required | Required |
| Full snapshot gate (`bun run gates` + coverage floors + native/runtime lanes) | Not run per edit | Mandatory once before tagging |
| Signed GitHub Release (`SHA256SUMS.sig`, optional `release-keys.json.sig`) and npm OIDC | Never | Mandatory for client & external delivery |
