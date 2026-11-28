# Consumer breaking changes

This register records every breaking change between published minor versions of `stitchdevkit`.

## 0.292.0 → 0.293.1

First public Stitch-family release (`stitchdevkit`) with concise everyday developer conventions, Node 26 ESM compatibility and a clean single-package suite contract.

| Area | Now | What to do when upgrading |
|---|---|---|
| Package and subpaths | `stitchdevkit` and `stitchdevkit/*` | Install `stitchdevkit` and import from `stitchdevkit`, `stitchdevkit/quality`, `stitchdevkit/release`, `stitchdevkit/runtime`, `stitchdevkit/fs` |
| CLI binaries | `devkit-run`, `devkit-quality`, `devkit-doctor`, `devkit-verify`, `devkit-update`, `devkit-vendored`, `devkit-apps-install` | Invoke the `devkit-*` binaries in `package.json` scripts and CI |
| Project config directory | `.devkit/` (`.devkit/gate.json`, `.devkit/plugins/`, `.devkit/dependencies.json`, `.devkit/archives/`) | Place project gate declarations and materialized GritQL plugins under `.devkit/` and run `devkit-quality plugins .devkit/plugins` |
| Environment variables | `DEVKIT_*` (`DEVKIT_NODE_ROOT`, `DEVKIT_RELEASE_SHA`, `DEVKIT_GATE_WAIT_SECONDS`, …) | Use `DEVKIT_*` for test isolation, release runtime context and queue waits |
| Owner config | `~/.config/devkit/owner.json` (`schema: "devkit-owner/v1"`) | Store per-user stamp timezone under `~/.config/devkit/owner.json` |
| Host directories | `/etc/stitchdevkit`, `/var/lib/stitchdevkit`, `/usr/local/lib/stitchdevkit`, `/run/stitchdevkit`, `~/Library/Application Support/StitchDevKit/`, `com.stitchdevkit.*` | Install or re-bind host runtime profiles and units under `stitchdevkit` |
| Suite manifest contract | Single-package `stitchdevkit` suites only (`HISTORICAL_PACKAGE_NAMES` removed) | Remove any reference to retired multi-package suite names |
| Bundled dependency pin | `stitchkit@0.134.0` and `stitchkit-tui@0.5.7` | Refresh lockfiles after upgrading |
