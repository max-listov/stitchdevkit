# AGENTS.md

Agent orientation for working in this repository. For full engineering, testing and release
invariants, read [`CLAUDE.md`](./CLAUDE.md). For an LLM-indexed map of entrypoints and architecture
documents, read [`llms.txt`](./llms.txt).

## Repository layout

- `packages/sdk/` — single publishable `stitchdevkit` package:
  - `src/` — core accountability, finite command execution, filesystem/wire primitives, suite manifests and package emitter;
  - `release/src/` — exact-SHA release engine, supervisors (PM2, systemd, static, macOS desktop), probes, read-only node observation and shared run admission;
  - `quality/src/` — Biome presets, GritQL plugins, semantic scanner, passport/backlog/requirements contracts;
- `scripts/` — gate runner, release transaction, publication pipeline (`public-source.ts`, `dependency-inventory.ts`, `publication-guard.ts`, `gen-llms.ts`);
- `test/` — repository-wide contract tests enforcing imports, exports, English-only text, public privacy and workflow pins;
- `examples/` — typechecked, runnable usage examples;
- `contrib/` — standalone host installer (`install.sh`) with Ed25519 signature verification;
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
