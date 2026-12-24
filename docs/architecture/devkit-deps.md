---
title: Dependency upgrades (devkit-deps)
description: Registry resolution, credentials, byte and age limits, Ed25519-verified tarball updates, and atomic multi-root rollback in devkit-deps.
type: architecture
status: active
created: 2026-12-09 19:54 +04:00
updated: 2026-12-09 19:54 +04:00
---

# Dependency upgrades (`devkit-deps`)

`devkit-deps` (`packages/sdk/src/deps-cli.ts`, `packages/sdk/src/deps/*.ts`) upgrades npm registry
dependencies and Ed25519-verified `file:` tarball archives across every install boundary of a
repository, while enforcing `.passport.json` pins, Bun registry/quarantine rules, anti-downgrade
invariants, and all-or-nothing rollback.

## CLI surface and exit codes

```bash
devkit-deps upgrade [--dry-run] [--json] [--cwd <dir>] [--github-api-base <url>]
```

- `--dry-run` plans all registry and signed tarball upgrades, validates every invariant, and prints
  the report without writing manifests, tarballs, or running `bun install` / `bun outdated`.
- `--json` emits the structured `UpgradeDependenciesResult` object (`status`, `root`, `dryRun`,
  `hasWorkspaces`, `installRoots`, `manifestsScanned`, `manifestsUpdated`, `changes`, `tarballs`,
  `pinned`, `skipped`, `held`, `configNotRead`, `outdatedExempted`, `remainingUnpinnedStable`,
  `secondCopies`).
- `--cwd <dir>` selects the project root (default `.`).
- `--github-api-base <url>` overrides the GitHub Releases API origin (default
  `https://api.github.com`; loopback `http:` is allowed for tests).

Exit codes: `0` when `status === 'ok'`, `1` when unpinned stable updates remain
(`status === 'outdated-remaining'`) or an error occurs (printing the full `caused by:` chain to
stderr), and `2` on CLI argument errors.

## Install roots and manifest scope

`projectInstallRoots` (`deps/install-boundaries.ts`) collects:

1. The project root and every workspace member declared in root `package.json` (`workspaces`).
2. Every separate install boundary declared by the repository's DevKit declarations (for example a
   dual-install `scripts/release/package.json` with its own `bun.lock`). Stray manifests such as
   vendored fixtures or examples are ignored.

Each manifest (`MAX_MANIFEST_BYTES = 1 MiB`) is upgraded across `dependencies`, `devDependencies`,
and `optionalDependencies`. Non-registry specifiers (`workspace:`, `file:`, `link:`, `catalog:`,
`portal:`, `git:`, `git+`, `http://`, `https://`, `github:`, `jsr:`, `patch:`) are skipped unless
a `file:` specifier names a package declared under `rules.dependencies.tarballs`.

Fields that decide versions outside the upgradeable sections are never mutated silently and are
reported explicitly (`deps/unmanaged-fields.ts`):

- `peerDependencies` — reported in `skipped`; if a planned upgrade moves the same manifest's own
  copy outside its `peerDependencies` range, the report calls out the incompatibility for manual
  widening.
- `overrides` and `resolutions` of the install root — reported in `skipped`, and any dependency they
  override is placed in `held` rather than rewritten to a version `bun install` would ignore.
- `catalog` and `catalogs` (top-level or under `workspaces`) — reported in `skipped` alongside the
  `catalog:` dependencies referencing them.

## Registry configuration, credentials, and environment variables

`readRegistryConfig` (`deps/registry-config.ts`, `deps/config-values.ts`) resolves per-install-root
registries and `Authorization` headers in the exact precedence order used by `bun install` (later
sources override earlier ones):

1. User `.npmrc` (`$XDG_CONFIG_HOME/.npmrc` when `XDG_CONFIG_HOME` is an absolute path, otherwise
   `~/.npmrc`), then `<installRoot>/.npmrc`.
2. User `.bunfig.toml` (same directory choice), then `<installRoot>/bunfig.toml`.
3. Environment registry variables: `NPM_CONFIG_REGISTRY` / `npm_config_registry`, then
   `BUN_CONFIG_REGISTRY` (default `https://registry.npmjs.org`).

Scoped registries (`@scope:registry=` in `.npmrc` and `[install.scopes]` in `bunfig.toml`) route
scoped packages to their scope's endpoint (`registryForPackage`); all other packages use the default
registry.

Credential resolution per endpoint:

1. Credentials written beside the registry URL in `bunfig.toml` (`token` → `Bearer`, `username` +
   `password` → `Basic`, or URL userinfo), or for the default registry the environment tokens
   `BUN_CONFIG_TOKEN`, `NPM_CONFIG_TOKEN`, or `npm_config_token` (`Bearer`).
2. `.npmrc` host-path credential blocks (`//<host[:port]>/<path>/:_authToken`, `_auth`, or
   `username` + base64 `_password`), matched longest-path-first by dropping one path segment at a
   time with default scheme ports (`443`/`80`) normalized out.
3. Userinfo embedded in an `.npmrc` `registry=` URL as the final fallback.

Strict configuration rules:

- Registry URLs must use `http:` or `https:`; invalid URLs or schemes refuse with
  `deps-registry-config-invalid`.
- Environment expansion supports `${NAME}` and optional `${NAME?}` in both `.npmrc` and
  `bunfig.toml`, plus bare `$NAME` in `bunfig.toml`. Any unset non-optional variable refuses with
  `deps-registry-config-invalid` naming the file, key, and variable rather than falling back to
  literal text or an empty string.
- Configuration files follow symlinks and are bounded to `MAX_CONFIG_BYTES` (64 KiB). An existing
  file that is unreadable, non-regular, or larger than 64 KiB is recorded in `configNotRead` and
  passed over, matching `bun install`.

## Metadata lookups, fast path, and byte/time limits

`fetchNpmRegistryMetadata` (`deps/stable-registry.ts`) queries registries concurrently (default
`DEFAULT_REGISTRY_CONCURRENCY = 8`), deduplicating requests per `(depth, registryUrl, packageName)`
within an install root. Each HTTP request is bounded by `REGISTRY_HTTP_TIMEOUT_MS` (30 s) and
streaming response byte caps (checked against both `Content-Length` and accumulated chunks, decoded
with fatal UTF-8):

| Path | Endpoint | `Accept` header | Response cap | When used |
|---|---|---|---|---|
| Fast path | `GET <registry>/<pkg>/latest` | `application/json` | `2 MiB` (`REGISTRY_LATEST_MAX_RESPONSE_BYTES`) | Default first query when `install.minimumReleaseAge` does not apply to the package |
| Abbreviated packument | `GET <registry>/<pkg>` | `application/vnd.npm.install-v1+json, application/json;q=0.9` | `128 MiB` (`REGISTRY_PACKUMENT_MAX_RESPONSE_BYTES`) | Fallback when `/latest` returns HTTP `400/404/405/406/501`, is oversized, invalid, mismatched, prerelease, deprecated, or not above the current version |
| Full packument with publish times | `GET <registry>/<pkg>` | `application/json` | `128 MiB` (`REGISTRY_PACKUMENT_MAX_RESPONSE_BYTES`) | Whenever `install.minimumReleaseAge` applies to the package (abbreviated packuments omit `time`) |

HTTP `404` on a single package throws `RegistryPackageMissing`, which holds that dependency in
`held` without aborting unrelated packages. HTTP `401`/`403` fails closed naming the credential
sources (`.npmrc`, `bunfig.toml`, `BUN_CONFIG_TOKEN`), and oversized or non-UTF-8/malformed
packuments fail closed.

## Version selection, `minimumReleaseAge`, range forms, and anti-downgrade

Target selection (`deps/upgrade-target.ts`, `deps/release-age.ts`, `deps/range-form.ts`):

1. **Current version:** the locked version from `bun.lock` (`deps/locked-versions.ts`) when it
   satisfies the manifest range; otherwise the range floor (`rangeFloor`).
2. **Eligible candidates:** published non-deprecated stable SemVer versions strictly above
   `current` (or prereleases sharing the exact same `major.minor.patch` core when `current` is
   already a prerelease). While `current <= dist-tags.latest`, `dist-tags.latest` caps the ceiling
   so higher versions published under another tag never become targets.
3. **Quarantine (`install.minimumReleaseAge`):** parsed from `bunfig.toml` using Bun's
   `parse_seconds` grammar (seconds or `<number><unit>` such as `90m`, `12 hours`, `3d`, `2 weeks`;
   `0` disables quarantine; invalid values refuse with `deps-registry-config-invalid`).
   `install.minimumReleaseAgeExcludes` exempts whole packages (`pkg`) or exact versions
   (`pkg@1.2.3 || 1.2.4`). When quarantine holds newer versions back, `chooseByReleaseAge` applies
   Bun's stability-window check (minimum gap `min(age, 7 days)` between consecutive releases) so
   `devkit-deps` never writes a version `bun install` would reject or pass over as unsettled.
4. **Range preservation:** single-comparator shapes (`^1.2.3`, `~1.2`, `=1.2.3`, exact `1.2.3`,
   `1.x`, `1`, and `npm:<alias>@<range>`) keep their operator and wildcard structure when rewritten
   around the target version; compound ranges (`>=1 <2`), dist-tags (`latest`), and bare `*` are
   skipped. `stitchdevkit` itself is always written as an exact version pin. When the rewritten spec
   equals the existing spec while `target > current`, the change is recorded as `kind: 'refreshed'`
   (resolved by `bun update`).
5. **Anti-downgrade guard:** before any file is written, `assertPlanNeverDowngrades`
   (`deps/upgrade-plan.ts`) verifies every non-pinned change has `target > current`, does not lower
   the range floor below `current`, and satisfies `target`; any violation refuses with
   `deps-plan-downgrade`.

## Passport policy (`rules.dependencies`)

`.passport.json` declares dependency rules under `rules.dependencies`
(`packages/sdk/quality/src/passport-rules-schema.ts`), validated by both `devkit-quality` and
`devkit-deps upgrade` before any network lookup:

```json
{
  "rules": {
    "dependencies": {
      "pin": {
        "typescript": { "range": "5.8.3", "reason": "Matches toolchain floor" },
        "apps/web:react": { "range": "19.1.0", "reason": "Pinned to framework release" }
      },
      "tarballs": {
        "acme-private-sdk": {
          "repository": "acme/private-sdk",
          "asset": "acme-private-sdk-{version}.tgz",
          "tagPrefix": "v",
          "publicKeyFile": ".devkit/keys/private-sdk.pub.pem"
        }
      }
    }
  }
}
```

- `rules.dependencies.pin`: maps `<pkg>` or workspace-scoped `<workspace-rel>:<pkg>` to a concrete
  SemVer `range` and mandatory `reason`. Workspace-scoped entries take precedence over global
  entries. Pinned dependencies are rewritten to their declared `range` when drifted and exempted from
  the post-upgrade `bun outdated` check.
- `rules.dependencies.tarballs`: maps an npm package name to a signed GitHub Release source
  (`repository` as `owner/repo`, `asset` template containing `{version}` once and ending in `.tgz`,
  optional `tagPrefix`, and **exactly one** of `publicKeyPem` or repository-relative
  `publicKeyFile`). Declaring the same package in both `pin` and `tarballs` is refused.

## Signed `file:` tarball upgrades

For every `file:` dependency whose package is declared in `rules.dependencies.tarballs`
(`deps/tarball-spec.ts`, `deps/signed-tarball-release.ts`, `deps/tarball-plan.ts`):

1. **Path and key validation before any network call:** every `file:` spec must be a relative POSIX
   path inside the project root matching `source.asset` with no symlinks or `..` escapes
   (`deps-tarball-path-traversal`, `deps-tarball-spec-invalid`). The Ed25519 SPKI public key
   (`publicKeyPem` or confined regular `publicKeyFile`, max 64 KiB) is parsed upfront
   (`deps-tarball-public-key-invalid`).
2. **Signed release head selection:** fetches GitHub Releases via `/repos/<repo>/releases/latest`
   (when `tagPrefix` is omitted) or `/repos/<repo>/releases?per_page=30`, ignoring drafts and
   prereleases and selecting the highest stable SemVer asset matching `source.asset` (and
   `tagPrefix`). `GH_TOKEN`/`GITHUB_TOKEN` is forwarded strictly to the API base origin
   (`sameOriginBearerToken`), never across cross-origin download redirects.
3. **Ed25519 signature verification before trusting digests:** requires both `SHA256SUMS` and
   `SHA256SUMS.sig` (`SIGNATURE_MAX_BYTES = 4 KiB`, `TARBALL_TRANSFER_TIMEOUT_MS = 120 s`), verifies
   `SHA256SUMS` against `SHA256SUMS.sig` under the declared Ed25519 key
   (`deps-tarball-signature-missing`, `deps-tarball-signature-invalid`,
   `deps-tarball-checksums-invalid`), and requires the target asset to be listed in `SHA256SUMS`
   (`deps-tarball-checksum-missing`).
4. **Anti-downgrade and target safety:** refuses a release older than the manifest's current tarball
   version (`deps-tarball-downgrade`), verifies the destination path stays inside the project root
   and is not a symlink or directory, and refuses conflicting archives targeting the same path
   (`deps-tarball-target-conflict`).
5. **In-memory SHA-256 verification before any disk write:** outside `--dry-run`, downloads each
   planned tarball in memory (bounded to `MAX_TARBALL_BYTES = 512 MiB`) and verifies its SHA-256
   against the signed `SHA256SUMS` entry (`deps-tarball-checksum-mismatch`) before any manifest or
   archive is written to disk.

## Atomic multi-root apply, `bun outdated` verification, and rollback

Outside `--dry-run`, `upgradeDependencies` (`deps/upgrade.ts`, `deps/upgrade-rollback.ts`) executes
as one transactional sequence across every install root:

1. **Pre-write snapshot:** reads original bytes and file modes for every discovered `package.json`,
   every install root's `bun.lock` and `bun.lockb`, and every planned target and replaced tarball
   path.
2. **Atomic writes:** writes verified tarball archives with `writeFileAtomic` (mode `0o644`) and
   updated manifests preserving indentation, trailing newline, and original file mode.
3. **Per-root install and verification:** for each install root (300 s command timeout, 16 MiB
   capture ceiling), runs `bun install`, runs `bun update [-r] <refreshed...>` when any range was
   refreshed in place, and parses `bun outdated [-r]` stdout (`deps/outdated-check.ts`).
4. **Superseded tarball cleanup:** only after every install root succeeds, removes replaced tarball
   files that are no longer referenced by any manifest section (`dependencies`, `devDependencies`,
   `optionalDependencies`, `peerDependencies`, `overrides`, `resolutions`).
5. **Rollback on failure:** if any write, `bun install`, `bun update`, `bun outdated`, or cleanup
   step throws, `restoreChangedFiles` atomically restores every file whose bytes or mode changed
   (and removes newly created files that did not exist before), throwing `DepsUpgradeRolledBack`
   (`deps-upgrade-rolled-back`, noting that `node_modules` may require `bun install` to settle) or
   `DepsUpgradeRestoreFailed` (`deps-upgrade-restore-failed`) if any file could not be restored.
6. **Second copies:** reads the lockfile each root now has and names every direct dependency that
   another direct dependency brings in a different version (`secondCopies`, `deps/locked-versions.ts`),
   with the range it asks for. It does not change the exit code: one copy needs a release of the package
   that asks. In a dry run the field is `null`, because no lockfile was written.
7. **Final status:** `evaluateOutdatedRows` exempts `peerDependencies`, held dependencies, declared
   pins, release-age-held versions (`*` when `latest <= current`), non-stable `latest`, and
   deprecated `latest`; any remaining unpinned stable update returns `status: 'outdated-remaining'`
   and exits `1`.
