---
title: The package is named for the product
description: The single package is stitchdevkit without a scope in packages/sdk, with short everyday devkit-* CLIs, .devkit/ project files and DEVKIT_* environment variables.
type: decision
status: accepted
created: 2026-10-12 23:09 +07:00
updated: 2026-12-29 16:49 +04:00
---

# Decision

The package is called `stitchdevkit` (**StitchDevKit**). It has no npm scope; its subpaths are
`stitchdevkit/release`, `stitchdevkit/runtime`, `stitchdevkit/quality`, `stitchdevkit/fs` and
the other curated exports. The package directory is `packages/sdk`, the archive is
`stitchdevkit-<version>.tgz`, and the package's release unit is `sdk`.

Everyday developer-facing names stay short and readable:

- Project configuration directory: `.devkit/` (`.devkit/gate.json`, `.devkit/plugins/`,
  `.devkit/dependencies.json`, `.devkit/archives/`).
- CLI binaries: `devkit-doctor`, `devkit-verify`, `devkit-quality`, `devkit-update`,
  `devkit-vendored`, `devkit-run`, `devkit-apps-install`.
- Environment variables: `DEVKIT_*` (`DEVKIT_NODE_ROOT`, `DEVKIT_RELEASE_SHA`,
  `DEVKIT_GATE_WAIT_SECONDS`, …).
- User configuration and Git refs: `~/.config/devkit/owner.json` (`devkit-owner/v1`),
  `refs/devkit/*`, `refs/notes/devkit/*`, `devkit-run-<hex>.scope`.

Host-wide Linux and macOS system paths use the full product name (`/etc/stitchdevkit/`,
`/var/lib/stitchdevkit/`, `/usr/local/lib/stitchdevkit/`, `/run/stitchdevkit/`,
`~/Library/Application Support/StitchDevKit/`, `com.stitchdevkit.*`) so shared machines never
collide with third-party packages.

# Why

- `stitchdevkit` places the toolkit directly in the public Stitch family (`stitchkit`,
  `stitchwire`, `stitchmux`, `stitchdevkit`) without occupying the already-taken `devkit` npm name
  and without running three words together into an unreadable single token.
- Short `.devkit/`, `devkit-*` and `DEVKIT_*` surfaces keep scripts, configs and logs concise for
  everyday use across repositories.
- One unscoped package with curated subpaths avoids split-version drift between quality, release
  and runtime helpers while keeping browser-safe and zero-weight entrypoints isolated.
- Keeping host system directories namespaced under `stitchdevkit` guarantees clean separation on
  any external Linux or macOS host.

# How it is built

- The canonical package name lives in one module, `packages/sdk/src/package-identity.ts`
  (`DEVKIT_PACKAGE_NAME = 'stitchdevkit'`).
- The archive file name is derived from the package name in one place (`packageArchiveName`).
- `test/the-old-package-name-lives-only-in-history.test.ts` guards the repository against re-introducing retired package, CLI, directory or environment names.
- `test/a-documented-command-names-a-package-not-a-bin.test.ts` ensures documentation never invokes
  a `devkit-*` binary via `bunx`, which would resolve an unrelated package name from the registry.

# Rejected

- `devkit` — already taken on the npm registry by an unrelated package.
- Unhyphenated three-word concatenation — three roots concatenated without a separator create an
  unreadable consonant cluster in CLI commands and environment variables.
- Keeping multi-package legacy aliases — a single canonical package contract avoids parallel
  readers and compatibility shims.
