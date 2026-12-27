# AGENTS.md

Agent orientation for working in this repository. For full engineering, testing and release
invariants, read [`CLAUDE.md`](./CLAUDE.md). For an LLM-indexed map of entrypoints and architecture
documents, read [`llms.txt`](./llms.txt).

## Repository layout

- `packages/sdk/` — single publishable `stitchdevkit` package:
  - `src/` — core accountability, finite command execution, filesystem/wire primitives, suite manifests and package emitter;
  - `release/src/` — exact-SHA release engine, supervisors (systemd, static, macOS desktop), probes, read-only node observation and shared run admission;
  - `quality/src/` — Biome presets, GritQL plugins, semantic scanner, passport/backlog/requirements contracts;
- `scripts/` — gate runner, release transaction, publication pipeline (`public-source.ts`, `dependency-inventory.ts`, `publication-guard.ts`, `gen-llms.ts`);
- `test/` — repository-wide contract tests enforcing imports, exports, English-only text, public privacy and workflow pins;
- `examples/` — typechecked, runnable usage examples;
- `docs/architecture/` — present-tense technical specifications indexed in [`README.md`](./README.md).

## Key commands

```bash
bun install --frozen-lockfile
bun run check
bun run lint
bun run docs:check
bun run release:readiness
bun test --isolate <test-file>
bun run gates
```

## Hard boundaries

1. **Always treat this checkout as public:** never write private consumer names, personal home paths, emails, credentials or fleet routing metadata anywhere in source, tests, scripts or docs.
2. **Never remove `private: true` from source `package.json` files:** public npm artifacts are assembled exclusively inside `dist/` by `scripts/publication-guard.ts`.
3. **Never touch `packages/sdk/package.json` `exports` without updating `test/public-export-lists*.ts`, `packages/sdk/CONSUMER_BREAKING_CHANGES.md` and `llms.txt`.**
4. **Never use `sed -i` or truncate-in-place scripts:** write edits atomically preserving file modes.
5. **Run cold typecheck (`bun run check`) after editing any `.ts` file:** root `tsc` alone does not typecheck `packages/sdk/`.

## Changelog brief (Keep a Changelog 2.0.0)

Every unpublished entry in `packages/sdk/CHANGELOG.md` is validated by `bun run release:readiness` and `buildLibraryReleaseNotes`:

- **Heading & summary:** `## X.Y.Z — YYYY-MM-DD`, one blank line, then one plain-text summary paragraph (10–300 characters; no backticks, markdown links, or raw URLs). It says what was wrong or missing and what a person has now, in one to three sentences without file names or internal terms: it is read aloud when the release goes out.
- **Sections:** use `### ` headings from `⚠️ Breaking changes`, `Security`, `Highlights`, `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed`. Put `### ⚠️ Breaking changes` first when present (with `**Who must act:** <audience>` and at least one bullet) and `### Security` before feature/fix sections. Group large sections with `#### <Area>` subheadings.
- **Version calibre:** never place breaking changes or a non-empty `### Removed` section in a patch (`0.y.z` with `y >= 1` or `>= 1.0.0`) or in a `>= 1.0.0` minor release; never place `**Who must act:**` or `Breaking:` callouts outside `### ⚠️ Breaking changes`.
- **Style & links:** keep top-level bullet headlines concise (soft warning at 300 chars excluding link URLs) and move details to indented sub-bullets; avoid blank lines between sibling top-level bullets; write in English (no Cyrillic); link local docs (`./CONSUMER_BREAKING_CHANGES.md`, `../../docs/architecture/...`) and ADRs with relative markdown links (never root-relative `/...` paths).
