---
title: Public publication pipeline and safeguards
description: History-free source snapshots, runtime license notices, dist-only npm packaging, release/rollback separation, signed install and audit boundaries.
type: architecture
status: active
created: 2026-11-28 08:50 +08:00
updated: 2026-12-25 07:38 +04:00
---

# Public publication pipeline and safeguards

Public publication separates what developers edit in the working repository from what ships to
public Git, GitHub Releases and npm. Every step is fail-closed and deterministic.

## 1. History-free public source snapshot

`scripts/public-source.ts` builds and verifies an isolated, history-free source snapshot:

```bash
bun run publication:snapshot --out /tmp/devkit-snapshot
bun run publication:snapshot --verify /tmp/devkit-snapshot
```

The snapshot excludes `.git`, `node_modules`, `dist`, `build`, `.tsbuildinfo`, runtime `.devkit`
receipts, editor directories and transient test fixtures. Hidden files are refused by default
except the explicitly allowed root configuration files (`.editorconfig`, `.gitattributes`,
`.gitignore`, `.passport.json`), `.github/` and materialized `.devkit/plugins/`. Symlinks and
non-regular filesystem entries are refused outright.

Every included file is copied with normalized permissions (`0644` or `0755`) and recorded in sorted
order in `SOURCE_MANIFEST.json` (`public-source-manifest/v1`) with its byte count, mode, SHA-256
and the overall `treeSha256`. `--verify` walks the snapshot directory independently and refuses
any missing file, extra file, `.git` directory, symlink, mode drift or digest mismatch.

## 2. Runtime dependency license inventory

`scripts/dependency-inventory.ts` walks every declared and transitive runtime dependency of
`packages/sdk/package.json` inside `node_modules` and generates `THIRD_PARTY_NOTICES.txt`
containing each package's name, version, declared license and verbatim license or notice files.
Any missing required dependency or dependency with neither a declared license nor a license text
file fails closed.

```bash
bun run publication:notices           # regenerate THIRD_PARTY_NOTICES.txt
bun run publication:notices:check     # fail if THIRD_PARTY_NOTICES.txt drifted
```

## 3. Source `private: true` boundary and `dist/` packaging

Both the root `package.json` and `packages/sdk/package.json` permanently declare `"private": true`,
so an accidental `npm publish` from the source checkout fails immediately with `EPRIVATE`.

`scripts/publication-guard.ts` assembles publishable artifacts strictly under `dist/`:

- `bun run publication:stage-npm` builds the compiled library into `dist/npm-package/` (emitted
  `.js` and `.d.ts` with `.js` relative specifiers — zero `.ts` import extensions — plus
  `LICENSE`, `llms.txt` and `THIRD_PARTY_NOTICES.txt`), removes `private`, writes clean public
  metadata (`license: "MIT"`, `author: "Max Listov"` with no email, `repository`, `homepage`,
  `bugs`, `keywords`, `publishConfig.access: "public"`) and verifies zero `workspace:` or `file:`
  dependency specifiers.
- `bun run publication:assemble` packs the staged npm directory into two strictly separated sibling
  directories under `dist/public-release/`:
  - `release/` — public GitHub Release assets only (`stitchdevkit-<version>.tgz`,
    `devkit-switch-<version>-linux-amd64`, `devkit-switch-<version>-linux-arm64`, `install.sh`,
    `manifest.json`, `THIRD_PARTY_NOTICES.txt`, `SHA256SUMS`, and optional Ed25519 `SHA256SUMS.sig`).
  - `rollback/` — operator-only rollback metadata (`rollback-note.json`), never uploaded to a
    public release.
- `manifest.json` follows the release contract applications install by (`stitch-release/1`,
  [installable-release.md](./installable-release.md)): `tool`, `version`, `builtAt` (the time of the release
  commit, so two builds of it are one release), `requires` (the Bun the package is built with) and every file
  with its `kind` (`package`, `installer`, `notices`, `node-binary`), `platform`, `arch`, `sha256` and `bytes`.
  All of them and `manifest.json` itself are listed in `SHA256SUMS` and covered by `SHA256SUMS.sig`.
- `verifyPublicReleaseDirectory` refuses any rollback file, private key (`*.pem`, `*.key`),
  internal origin file, `.manifest.json` sidecar or unlisted file inside `release/`, validates
  `manifest.json` against its artifacts on disk, and re-hashes every asset against `SHA256SUMS`.
- `SHA256SUMS.sig` is verified against the pinned release key (or `--pubkey <file>`) both when
  `--assemble --sign` writes it and when `--verify` reads it; a signing key whose public half is
  neither the pinned key nor a key of the verified `release-keys.json` ring is refused.

## 4. npm OIDC publishing, signing key pin and installer contract

- **Pinned release signing key (`keyId: stitchdevkit-release-2026-ed25519`):**

  ```text
  -----BEGIN PUBLIC KEY-----
  MCowBQYDK2VwAyEAOVrFh/nmG6zF3h77cA9CNVjP3Y96frJxSjaG4L5qd4w=
  -----END PUBLIC KEY-----
  ```

  Rotation policy: dual-signed overlap across at least one minor release before retiring a `keyId`.
- **Offline root key rotation (`stitch-release-keys/v1`):**
  Releases can ship a paired `release-keys.json` + `release-keys.json.sig` (signed by an offline
  Ed25519 root key that never resides on online CI). Each key entry declares `keyId`,
  `publicKeyPem`, `notBefore`, `notAfter`, and `status` (`active | revoked`), alongside
  `repository`, `version`, `issuedAt`, `expiresAt`, and `revokedKeyIds`.
  - Operators generate and verify key rings offline via `scripts/release-key-ring.ts` (`sign` / `verify`)
    and attach them with `scripts/publication-guard.ts --assemble --key-ring … --key-ring-sig … --root-pubkey …`.
  - Nodes configured with `devkit source --github-releases <owner/repo> --root-public-key <file>`
    verify `release-keys.json.sig` first during `devkit update`, reject
    expired/not-yet-valid/revoked keys and tampered lists (`key-expired`, `key-revoked`,
    `key-ring-expired`, `invalid-key-ring-signature`), and persist an anti-rollback + latching floor
    in `<stateRoot>/release-key-ring-floor.json` (on `apply`, never `--check`) so stripping or
    rolling back `release-keys.json` fails closed (`key-ring-downgrade-refused`, `key-ring-rollback`).
    The stateless installer `contrib/install.sh --root-pubkey <file>` verifies the same signed
    `release-keys.json` + `release-keys.json.sig` bundle before extraction without persisting a floor.
  - Until an operator pins a live offline root key, the built-in default root key remains `null` and
    existing pinned-key releases continue to verify without `release-keys.json` unless `--root-public-key`
    or a latched floor is active.
- `.github/workflows/npm-publish.yml` is a manual `workflow_dispatch` workflow pinned to immutable
  action commit SHAs, which `bun run release` dispatches on the tag's own ref while the GitHub
  Release of that tag is still a draft. Its `release` job (`contents: write`, because a draft is
  visible only with write access, and no repository code) downloads the draft's signed assets. Its
  `publish` job runs in the `npm-production` GitHub Environment with `id-token: write`, checks out
  the exact tag, verifies those assets with `bun run publication:guard-release` and runs
  `bun scripts/release/npm-publish.ts`, which publishes the signed `stitchdevkit-<version>.tgz`
  through `publishTrustedNpmPackages` instead of packing another. npm therefore serves the bytes the
  release signed, with provenance naming `refs/tags/v<version>`, and the release is made public only
  after `verify` has checked both ([release-suite.md](release-suite.md), "Publishing a release").
- `stitchdevkit/release/npm` provides the shared, lightweight npm Trusted Publishing and provenance
  verification contract for single-package and multi-package releases (compatible with both Bun and
  pure Node ESM without pulling in the release engine, `bun:ffi` or quality modules):
  - `publishTrustedNpmPackages` verifies GitHub OIDC publish context (`GITHUB_ACTIONS`,
    `ACTIONS_ID_TOKEN_REQUEST_URL`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN`) and refuses ambient
    `NODE_AUTH_TOKEN` / `NPM_TOKEN`, pre-checks every subject before publishing any tarball (idempotently
    skipping already-verified matching tarballs and refusing `metadata-only` or `tarball-mismatch`
    drift), publishes sealed `.tgz` archives with `--provenance --access public`, and waits until
    all three registry visibility surfaces converge (`waitForNpmVisibility`: version document with
    tarball integrity, abbreviated packument `Accept: application/vnd.npm.install-v1+json`, and
    exactly one SLSA v1 `application/vnd.in-toto+json` attestation).
  - `verifyTrustedNpmPackages` verifies published packages from any machine with zero npm tokens:
    it waits on the three visibility surfaces, checks `_npmUser.trustedPublisher.id === 'github'`,
    `dist.attestations.provenance.predicateType`, canonical `dist.attestations.url` (including
    scoped `@scope%2fpkg` / `@scope%2Fpkg` normalization), and the decoded SLSA v1 in-toto
    statement (`subject` PURL + `sha512`, `workflow.repository`, `workflow.ref`, `workflow.path`,
    same-element `resolvedDependencies` binding, `github-hosted` builder and anchored
    `invocationId`), then installs into an isolated `0o700` scratch directory with `--registry`,
    empty `--userconfig`, rotating `--cache` (retrying only exact-subject `ETARGET` via
    `foreign-text/npm.ts`) and runs `npm audit signatures` once over the verified set.
    `TrustedNpmSourceSchema` defaults `workflowRef` to `refs/tags/<tag>` for tag-checked-out
    workflows and accepts an explicit `workflowRef` (such as `refs/heads/main`) for workflows
    dispatched on a branch ref.
  - `bun run publication:verify-npm` (`scripts/verify-npm-publication.ts`) runs the verifier against
    a sealed local `.tgz` archive and emits a JSON summary (accepting `--archive`, `--version`,
    `--sha`, `--tag`, `--name`, `--repository`, `--workflow-path`, `--workflow-ref`, `--registry`,
    `--no-wait`).
- `contrib/install.sh` (also attached as `install.sh` to each GitHub Release) is written in strict
  POSIX `sh` (`#!/bin/sh`, `set -eu`, clean under `shellcheck -s sh` and `dash -n`), is strictly
  non-interactive and supports `darwin-arm64`, `darwin-x64`, `linux-arm64` and `linux-x64`
  (exiting `2` with an explicit reason on unsupported platforms or `--base-url` userinfo bypasses).
  Key flags:
  - `--version <X.Y.Z|vX.Y.Z>` (default: latest release via HTTPS redirect, avoiding API limits),
  - `--from <release-dir>` (the release from a local directory, every listed file verified; with `--version` it must be that version),
  - `--pubkey <file>` (override pinned release signing key),
  - `--root-pubkey <file>` (verify signed `release-keys.json` + `release-keys.json.sig` offline root key ring),
  - `--no-install-bun` (never downloads or executes a Bun installer),
  - `--no-install-deps` (skip `bun install --production` inside the staged package; by default,
    when Bun is available, `install.sh` populates `node_modules` via
    `bun install --production --no-save --ignore-scripts --prefer-offline` inside a same-filesystem
    staging directory `$PREFIX/.package.staging.<pid>` with output routed to a temporary log so
    `--json` stdout stays pure JSON),
  - `--json` (prints one line on stdout: `tool`, `action` (`installed`, `updated`, `noop`, or `uninstalled` after `--uninstall`), `fromVersion`, `toVersion`, and DevKit's own `repaired`, `path`, `configured`, `warnings`),
  - `--uninstall` (non-interactive removal of the installed package, `.install-state` and managed `devkit` shim).
- Before downloading or extracting any archive, `install.sh` fetches `SHA256SUMS` and
  `SHA256SUMS.sig` over HTTPS (`--proto '=https' --proto-redir '=https'`), verifies the Ed25519
  signature via Bun/Node `node:crypto` (falling back to OpenSSL 3+ only when Bun/Node are absent,
  never relying on stock macOS LibreSSL `-rawin`), checks `$PREFIX/.install-state` plus intact
  shim and `node_modules` for fast-path idempotency (honestly repairing missing dependencies or
  stale shims with `repaired: true`), verifies the archive SHA-256, and swaps
  `package/` + `~/.local/bin/devkit` atomically on the same filesystem with backup/rollback on
  failure. It never installs an older version over a newer one, and one installation runs at a time per
  prefix (a lock directory beside it; the lock of a process that is gone is taken over). A run killed
  between its two renames is repaired by the next one. Exit codes: `0` done or already there, `1` local or
  dependency-install error, `2` refused by a rule (usage, unsupported platform, an older version, another
  installation running), `3` network, signature, checksum or another version than asked for. The last line of
  stderr is the reason. `bun run installer:prove` proves all of it ([installable-release.md](./installable-release.md)).
- The installed `devkit` starts the Bun that `install.sh` ran with, by its path. When that one is gone it takes the Bun on
  `PATH`, then `~/.bun/bin/bun`, and says where it looked when there is none. So it works in a terminal without Bun on
  `PATH`, and puts the folder of its Bun last on the `PATH` of what it starts. `install.sh` also finds a Bun in
  `~/.bun/bin` that is not on `PATH`, and names the command's own folder in `warnings` when `PATH` does not have it; it
  changes no shell file.
- Read-only status probes: `devkit --version` prints the binary version immediately without
  starting any daemon, and `devkit status --json` distinguishes `installed-unconfigured` (binary
  installed without a host profile or update source) from `installed-configured` and
  `installed-degraded`.
- **Idempotent `gh` retries in forge publication stages (`transports/gh-idempotent.ts`,
  `library/commands.ts`, `library/forge-stages.ts`):** all idempotent `gh` reads, downloads, and
  state-setting calls (`gh api` release listing, `gh release download --clobber`, `gh run download`
  into per-attempt `.gh-run-download-<attempt>` directories, `gh release edit --draft=false`, and
  workflow-run queries/watches) share `askIdempotentGh` (default 3 attempts, 1 s linear backoff).
  Retries fire only on transient HTTP statuses (`429`, `500`, `502`, `503`, `504`), status-less
  Go/`gh` transport errors (`isTransientGhTransportError` in `foreign-text/gh.ts`), and single-call
  timeouts; permanent auth/CLI/TLS-certificate/`no such host` failures and non-idempotent creation
  calls (`gh release create`, `gh workflow run`) fail closed on the first attempt.
- **Sibling registry metadata propagation (`publication/sibling-metadata.ts`):** when a
  `publication-coordination/v1` observer discovers (`candidate-discovery.ts`) or reconciles
  (`candidate-observer.ts`) a publication candidate across multiple registries,
  `findSiblingReleaseMetadata` scans up to 5,000 newest `release.publication/v1` journal records in
  batches of 24 across all run states (`running`, `verified`, `failed`, `superseded`) for a sibling
  registry matching `(projectId, packageName, sha, version)` with a different `registry`,
  propagating validated `releaseContent`, `releaseIntent`, `actor`, and `attemptNumber` fail-open
  (skipping invalid fields or unreadable journals without blocking publication).
  `enrichCoordinationMetadata` folds only the enriched fragment into the effective `transitionKey`
  via `canonicalDigest` (leaving `intentDigest` unchanged and leaving `transitionKey` byte-identical
  when nothing is enriched) so crash-replayed coordination writes never collide on `eventId`.

## 5. Honest boundaries of content auditing

Automated privacy scanning (`test/public-surface.test.ts` structural shape checks in this
repository, plus any operator-owned external inventory and secret audit run against snapshots and
`dist/`) certifies **only** the inspected text and unpacked archive bytes of the snapshot it was
given. It explicitly does **not** certify:

1. **Reachable Git history:** commits, commit author emails, reflogs, Git notes or historical
   blobs in a private development repository. Publishing from a dirty repository requires creating
   a fresh history-free repository from verified `public-source.ts` snapshots, never flipping
   visibility on uncleared history.
2. **Existing tags and remote release attachments:** historical Git tags and GitHub Release
   source/asset archives remain reachable until removed or replaced outside the current tree.
3. **Opaque binary or media assets:** binary images, compiled addons and compressed payloads other
   than inspected text/WebP metadata chunks require separate review before inclusion.
4. **External CI logs and artifacts:** workflow run logs, cached artifacts and third-party build
   services retain whatever was printed during past runs and are outside tree/archive scanning.
