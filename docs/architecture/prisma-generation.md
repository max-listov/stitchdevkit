---
title: Watch-safe Prisma client generation and repository hygiene
description: Single devkit prisma generate primitive with gitignored input/output fingerprinting, scratch-staged atomic sync for live file watchers, automatic dev-stand wiring, and devkit doctor hygiene checks.
type: architecture
status: active
created: 2026-12-20 19:17 +04:00
updated: 2026-12-29 11:15 +04:00
---

# Watch-safe Prisma client generation (`devkit prisma generate`)

Projects using Prisma 7 with Bun workspaces need client generation to stay fast, idempotent,
offline-capable, and safe alongside live `bun --watch` processes without tracking generated files
or schema fingerprints in Git.

## Command surface

```bash
devkit prisma generate [--check] [--force] [--cwd <dir>] [--schema <path>] [--config <path>] [--json]
```

- **Default mode (`generate`):** inspects the schema, generator versions, and `tsconfig.json`
  chain. When every declared output directory holds a valid `.devkit-prisma-fingerprint.json`
  whose `inputDigest` and `outputDigest` match disk, exits `0` immediately with zero writes.
  Otherwise stages generation in a temporary directory inside `node_modules/.cache` and swaps only
  changed files atomically.
- **Read-only verification (`--check`):** performs the same `inputDigest` and `outputDigest`
  verification without spawning Prisma or writing any files. Returns exit code `0` when current
  and `1` (`status: 'missing' | 'stale'`) otherwise.
- **Forced rebuild (`--force`):** runs scratch generation even when the fingerprint matches, still
  writing only files whose bytes changed.
- **Structured output (`--json`):** emits `devkit-prisma-generate/v1`, validated by
  `DevkitPrismaGenerateOutputSchema` on `stitchdevkit/cli`.

## Fingerprinting and workspace discovery

- **Inputs (`devkit-prisma-input/v1`):** SHA-256 over canonical JSON combining every `.prisma`
  file in the schema target (single file or multi-file directory, excluding `migrations/`),
  installed versions of `prisma`, `@prisma/client`, and any additional generator provider packages
  declared in `generator` blocks, the package `tsconfig.json` `extends` chain, and
  `package.json#type`.
- **Outputs (`devkit-prisma-output/v1`):** SHA-256 over all generated files inside each output
  directory excluding `.devkit-prisma-fingerprint.json`. Manual edits or deleted generated files
  fail `--check` and trigger automatic repair on `generate`.
- **Offline schema discovery:** `resolvePrismaWorkspace` reads `schema: '...'` statically from
  explicit `--config` or auto-discovered `prisma.config.*` / `prisma.schema.config.*` files
  without evaluating runtime environment loaders or requiring `DATABASE_URL`. When invoked from a
  monorepo root, a unique Prisma workspace package is resolved automatically; multiple Prisma
  workspaces fail closed with `prisma-workspace-ambiguous`.
- **Containment:** schemas and generator `output` paths that escape the repository root fail
  closed (`prisma-schema-outside-root`, `prisma-output-outside-root`). Every schema must declare
  at least one explicit `output` directory (`prisma-output-missing`).

## Watch-safe atomic replacement

Running `prisma generate` directly against a live checkout clears and rewrites the output
directory in place, causing active `bun --watch` processes to fail mid-reload with missing-module
errors. `devkit prisma generate` avoids that race:

1. Copies the unmodified `.prisma` schema files at their exact relative paths into a unique
   scratch directory under `<packageRoot>/node_modules/.cache/devkit-prisma-<pid>-<uuid>/` so
   Prisma resolves `tsconfig.json` and emits byte-identical imports.
2. Writes a minimal `prisma.config.mjs` inside the scratch directory pointing at the copied schema
   and runs the workspace's `node_modules/.bin/prisma` binary with local `.bin` directories
   prepended to `PATH`.
3. Computes `planPrismaClientSync(current, next)`:
   - skips files whose bytes are identical (`unchanged`);
   - writes newly added files first, then modified non-entry files, then entry modules
     (`client.ts`, `enums.ts`, `browser.ts`, `models.ts`, `index.ts`, `default.ts`, and `.js`
     equivalents) last via atomic rename;
   - removes obsolete files and empty directories only after all replacements are on disk;
   - writes `.devkit-prisma-fingerprint.json` atomically last with directory durability.

The client is readable by every account: files are `0644` and directories `0755`, whatever the umask of the caller is, so a
service with a `User=` of its own reads what root generated. A client an earlier DevKit left as `0600` is opened by the next
`devkit prisma generate`, also when it is current; `--check` changes nothing.

## Dev-stand and doctor integration

- **`devStandFromApp` (`devkit.config.ts` / `defineApp`):** whenever `migrate: prisma(...)` is
  declared and no role already owns the `prisma-generate` id, `devStandFromApp` prepends a shared
  oneshot job role `prisma-generate` (`job: { timeoutMs: 120_000 }`, `memoryPause: { mode: 'keep' }`)
  running `bun x --no-install devkit prisma generate` and adds `prisma-generate` to every runtime
  role's `dependsOn`.
- **`devkit doctor` (`prismaDoctorChecks`):** for repositories declaring Prisma schemas, verifies
  that every generator `output` directory is ignored by `.gitignore` with zero tracked files
  (`prisma-output-ignored`) and that no schema/client fingerprint marker (`prisma-client.schema.sha256`,
  `.devkit-prisma-fingerprint.json`, `*prisma*.sha256`, or `source-fingerprint.json` under a Prisma
  package) is tracked in Git (`prisma-fingerprint-untracked`).
