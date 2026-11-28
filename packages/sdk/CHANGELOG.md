# Changelog

## 0.293.1 (2026-11-29)

- Finalize the public package, repository and host-path identity as `stitchdevkit` (**StitchDevKit** / **DevKit**) with consistent Stitch family casing (`StitchKit`, `StitchMux`, `StitchWire`, `StitchDevKit`) across source, CLI output and documentation.
- Fix Node 26 ESM compatibility in `stitchdevkit/release` by adding `with { type: 'json' }` to the `package.json` import in `rehearsal-receipt.ts` and replacing top-level Bun-only `import.meta.dir` reads in `portable-userland.ts` and `host-apps/install.ts` with `path.dirname(fileURLToPath(import.meta.url))`, guarded by live Bun and Node subpath import tests plus a structural JSON-import attribute test.
- Refresh README visual assets with studio infographics for hero, docs and backlog lifecycle, exact-SHA release lifecycle and the four-project public Stitch family.

## 0.293.0 (2026-11-28)

- Rename the package, repository and system directories to `stitchdevkit` (**StitchDevKit**) as part of the public Stitch ecosystem alongside `stitchkit`, `stitchwire` and `stitchmux`.
- Adopt concise everyday developer names across every consumer surface: `.devkit/` configuration directory (`.devkit/gate.json`, `.devkit/plugins/`, `.devkit/dependencies.json`, `.devkit/archives/`), `devkit-*` CLI binaries (`devkit-run`, `devkit-quality`, `devkit-doctor`, `devkit-verify`, `devkit-update`, `devkit-vendored`, `devkit-apps-install`), `DEVKIT_*` environment variables, `~/.config/devkit/owner.json` (`devkit-owner/v1`), `refs/devkit/*`, `refs/notes/devkit/*` and `devkit-run-*.scope`.
- Isolate Linux and macOS host runtime paths under `/etc/stitchdevkit/`, `/var/lib/stitchdevkit/`, `/usr/local/lib/stitchdevkit/`, `/run/stitchdevkit/`, `~/Library/Application Support/StitchDevKit/` and `com.stitchdevkit.*` to prevent host path collisions on shared servers.
- Remove the retired three-package legacy supply layer (`HISTORICAL_PACKAGE_NAMES`) and historical pre-split changelog archives so `stitchdevkit` ships as a clean single-package contract.
- Upgrade the bundled `stitchkit` dependency pin to `0.134.0` (and `stitchkit-tui` to `0.5.7`), switch `.github/workflows/ci.yml` to manual `workflow_dispatch`, add `--sign <key.pem>` support to `scripts/publication-guard.ts --assemble`, and document npm and signed tarball installation in `README.md`.
