# Consumer breaking changes

This register records every breaking change between published minor versions of `stitchdevkit`.

## 0.293.1 → 0.294.0

Public npm consumer verification, participant project attribution, higher header placement of `requested-by` and epoch participant journals.

| Area | Now | What to do when upgrading |
|---|---|---|
| `DEFAULT_FIELD_ORDER` (`requested-by`) | `requested-by` stands immediately after `completed` and before `participants` | Run `devkit-quality backlog --write` on open tasks to reorder headers (closed `done/` history stays untouched) |
| `verifyInstalledRelease` and `verifyInstalledConsumerRelease` return type | Discriminated union `InstalledRelease` (`OriginInstalledRelease \| NpmInstalledRelease`, all exported as types from `stitchdevkit`) with `source: 'origin-suite' \| 'npm'`; callers passing explicit `publicKeyPem` still receive `OriginInstalledRelease` | Narrow on `release.source` when calling `verifyInstalledRelease({ root })` or `verifyInstalledConsumerRelease(root)` without `publicKeyPem` |
| Migrating `origin-suite` consumers to public npm | Presence of `.devkit/dependencies.json` keeps a repository in `origin-suite` mode; npm mode activates when `.devkit/dependencies.json` is absent | Delete `.devkit/dependencies.json` (and retired `.devkit/archives/`) after switching `package.json` manifests (including standalone boundaries such as `scripts/release/package.json`) to exact npm semver pins |
| `EpochJournal` and `Frontmatter` (`stitchdevkit/primitives`) | `EpochJournal` adds required `frontmatter: string \| null` and `Frontmatter` adds required `raw: string` | Include `frontmatter` / `raw` in any hand-constructed `EpochJournal` or `Frontmatter` test fixtures |
| Epoch participant attribution and `node-epoch` host wire schema | `epoch open --participant` sends optional `openedBy` to `node-epoch` (`EpochOpenRequestSchema` is strict); `_template-journal.md` uses `{{openedBy}}` and adds `opened by` / `closed by` rows; `_template-slice.md` adds `conducted by`; `epoch init` localizes labels from `rules.vocabulary` | Upgrade `node-epoch` on target hosts (`devkit update`) to `0.294.0+` before calling `epoch open --participant`; re-run `epoch init --force` or add attribution rows when adopting `rules.epochParticipantSince` |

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
