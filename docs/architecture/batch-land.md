---
title: Dependency-ordered batch landing into a shared checkout
description: Validate, lock, topologically order, format-check, atomically land, post-check with safe rollback, monotonically touch and observer-verify a prepared batch of files into an active checkout via stitchdevkit/batch-land and devkit-land.
type: architecture
status: active
created: 2026-12-04 20:50 +08:00
updated: 2026-12-18 23:07 +04:00
---

# Dependency-ordered batch landing

When a multi-file change cannot be typed into a shared checkout one file at a time without breaking concurrent builds or live dev servers, the change is prepared in an isolated copy directory and landed as one verified batch through `stitchdevkit/batch-land` and the `devkit-land` CLI.

## Failure modes addressed

- **Concurrent landings into one checkout:** two batches editing different files that share a contract or import both pass per-file hash preflight and break types together unless serialized by an exclusive per-checkout lock.
- **Concurrent checkout drift:** another writer modifies a live file or creates a file at a planned `add` target between batch preparation and landing.
- **Unformatted or lint-breaking writes:** a prepared copy that the formatter would rewrite or that violates project lint/plugin rules or workspace typechecks lands into a live checkout and reds the whole tree.
- **Transient import breakage:** a consumer module lands on disk before the schema or workspace module it imports, so a live bundler compiles an intermediate state with missing bindings.
- **Missed file-watcher events:** under high host load a dev server watcher misses an atomic rename or write and keeps serving stale module bytes until timestamps advance again.

## Public surface

- Library subpath: `stitchdevkit/batch-land` (`packages/sdk/src/batch-land/index.ts`)
  - `prepareBatchLandManifest` — diffs a staged directory against a checkout directory, skips byte-identical files into `unchanged`, verifies regular files and containment, and produces a validated `batch-land-manifest/v1`.
  - `orderBatchWritePaths` — builds an intra-batch dependency graph from JS/TS module imports (relative and monorepo workspace package imports) and computes deterministic exporter-before-importer write order. An import of an asset (`.png`, `.css`, `.svg`, fonts, media, `.wasm`, `.html`, `.txt`, `.md`) names that file and is not looked for as `x.png.ts` or `x.png/index.ts`; a module candidate under a path that is a file (`ENOTDIR`) or that is itself a directory (`EISDIR`) is absent, as a missing one is. Reading `x.png/index.ts` failed with `ENOTDIR`, and with it the check of a batch whose graph reached an image import.
  - `resolveAffectedWorkspaces` — maps changed checkout-relative paths to their owning workspace packages plus transitive reverse workspace dependents and reports `tsconfig.json` presence for targeted typechecks.
  - `acquireBatchLandLock` and `resolveDefaultBatchLandLockDir` — exclusive inter-process `flock` per canonical checkout root with holder metadata written directly inside the locked descriptor (`0o700` state directory, `0o600` `O_NOFOLLOW` lock file, never unlinked on release). Importing `stitchdevkit/batch-land` is Node-neutral; acquiring the kernel lock at runtime requires Bun because `kernelFlock()` loads `bun:ffi` lazily.
  - `landPreparedBatch` — executes the full landing pipeline (lock, preflight, stand-restart discovery and sensitive-prefix warnings, pre-write/format checks, staging + private `0o700` backups, pre-commit `lstat` re-check, atomic dependency-ordered commit, post-land checks with third-party-safe rollback, monotonic `utimes`, and observer verification with retouch recovery).
  - `DEV_STAND_DECLARATION_FILE` (`.devkit/dev-stand.json`), `DESKTOP_DEV_STACK_FILE` (`devkit.desktop-dev.ts`), `BatchLandDevStandDeclarationSchema`, `BatchLandStandEntrySchema`, `BatchLandDesktopDevStandEntrySchema`, `BatchLandStandRestartPathSchema` — strict schemas and constants for repository dev-stand discovery.
- CLI binary: `devkit-land` (`packages/sdk/src/batch-land/cli.ts`), also `devkit land`. The standalone host binary does not carry the native parser land reads imports with, so there `devkit land` runs the project's installed `stitchdevkit` (the checkout of `--checkout`, else the working directory), as `doctor` and `quality` do; without one it refuses with `land-project-install-required` instead of the parser's `Cannot find native binding`.
  - `devkit-land prepare --checkout <dir> --staged <dir> [--path <rel>...] [--remove <rel>...] [--out <file>] [--json]`
  - `devkit-land apply --checkout <dir> --staged <dir> --manifest <file> [--check] [--wait-ms <ms>] [--label <text>] [--lock-dir <dir>] [--format-check <json>] [--before-write-check <json>...] [--post-land-check <json>...] [--warn-prefix <prefix>...] [--verify-url <url>...] [--expected-status <code>] [--content-type <text>] [--verify-command <json-argv>...] [--expect <text>...] [--forbid <text>...] [--timeout-ms <ms>] [--retouch-delay-ms <ms>] [--max-retouch-attempts <n>] [--json]`

Exit codes for `devkit-land`:

| Exit code | Meaning |
|---|---|
| `0` | `--help`, successful `prepare`, or `apply` report with status `ok` or `checked` |
| `1` | `apply` report with status `refused`, `locked`, `format-refused`, `check-failed-rolled-back`, `observer-failed` or `failed`, or a `prepare` contract error |
| `2` | CLI usage error (missing required flags, unknown option, invalid integer or JSON spec) |

## Manifest contract (`batch-land-manifest/v1`)

```json
{
  "schema": "batch-land-manifest/v1",
  "replace": [
    {
      "path": "packages/shared/src/schema.ts",
      "expectedSha256": "<64-hex live digest at prepare time>",
      "sourceSha256": "<optional 64-hex staged digest>"
    }
  ],
  "add": [
    {
      "path": "packages/backend/src/handler.ts",
      "sourceSha256": "<optional 64-hex staged digest>"
    }
  ],
  "remove": [
    {
      "path": "packages/backend/src/obsolete.ts",
      "expectedSha256": "<64-hex live digest at prepare time>"
    }
  ],
  "warnPathPrefixes": ["native-shell"],
  "beforeWriteChecks": [
    {
      "name": "format",
      "argv": ["node_modules/.bin/biome", "format"],
      "passPaths": "staged",
      "extensions": [".ts", ".tsx", ".json"]
    }
  ],
  "postLandChecks": [
    {
      "name": "lint",
      "argv": ["node_modules/.bin/biome", "check", "--error-on-warnings"],
      "passPaths": "landed",
      "extensions": [".ts", ".tsx", ".js", ".jsx", ".json"]
    }
  ],
  "observers": [
    {
      "kind": "http",
      "url": "http://127.0.0.1:4173/health",
      "expectedStatus": 200,
      "contentTypeIncludes": "application/json",
      "expect": ["v2"],
      "forbid": ["SyntaxError"],
      "timeoutMs": 10000,
      "maxBodyBytes": 4194304
    }
  ]
}
```

### Path and collision invariants

- Every relative path uses POSIX forward slashes only and rejects empty strings, NUL bytes, backslashes, leading or trailing slashes, empty segments, `.` or `..` segments, and case-insensitive `.git` segments.
- Duplicate paths across `replace`, `add` and `remove` are rejected.
- File-versus-directory prefix collisions (such as `a/b` and `a/b/c`) are rejected.
- Case-insensitive collisions between `remove` and `add`/`replace` (such as removing `Foo.ts` while adding `foo.ts`) are rejected so case-insensitive filesystems such as APFS cannot delete a newly landed file during the trailing removal phase.
- Identical or nested `checkoutRoot` and `stagedRoot` paths are refused.
- `warnPathPrefixes` normalizes prefixes and matches strictly on segment boundaries (`path === prefix || path.startsWith(prefix + '/')`), emitting `sensitive-path-prefix` warnings before writes for paths not already covered by a declared stand warning.

## Stand restart discovery (`.devkit/dev-stand.json` / `devkit.desktop-dev.ts`)

Both `devkit-land apply` and `devkit-land apply --check` automatically discover declared dev stands in the live checkout and emit `stand-restart` warnings before writes, naming the affected stand and what restarts, without repeating lockfiles via manual `--warn-prefix` flags:

1. If `.devkit/dev-stand.json` (`devkit-dev-stand/v1`) exists in `checkoutRoot`, `devkit-land` reads it fail-closed (refusing symlinks, non-regular files, unreadable bytes, invalid JSON, duplicate entries, or schema errors with `status: "refused"` and refusal code `stand-declaration-invalid`) and evaluates each declared stand.
2. If `.devkit/dev-stand.json` is absent and `devkit.desktop-dev.ts` exists at `checkoutRoot`, `devkit-land` auto-discovers it as a single `kind: "desktop-dev"` stand.
3. If neither file exists, stand discovery spawns no subprocess and adds no warnings.

Each `kind: "desktop-dev"` stand module is verified for checkout containment (no symlinks or path escape) and evaluated once in a bounded `bun --no-env-file` subprocess whose structured JSON travels via a private scratch file (so module stdout never corrupts `devkit-land --json`). When `export` is omitted, the loader checks `default`, `desktopDevStack`, `devStack`, `stack`, `createDesktopDevStack`, `createDevStack`, `createStack`, or a single unambiguous stack-shaped object export, invoking a resolved factory function with zero arguments.

Restart rules derived from each stand are matched in impact priority (at most one `stand-restart` warning per `(path, stand)`):
- `lockfiles` inside `checkoutRoot` — restarts the stand group (`owner`, `Vite`, `app`, and `runtime` when `runtimeProcessMatcher`, `inspectRuntime`, or `extraBinaries` is declared).
- `cargoLockFiles` inside `checkoutRoot` — triggers native build/restart of the stand's desktop app (entries outside `checkoutRoot` such as a user Cargo cache lock are ignored).
- Optional `restartPaths` entries (`{ path, restarts }`) in `.devkit/dev-stand.json` — matched strictly on segment boundaries for additional native shell or runtime source directories.

Paths covered by a `stand-restart` warning are not duplicated as `sensitive-path-prefix` warnings; `--warn-prefix` and `manifest.warnPathPrefixes` continue to warn on extra paths outside stand declarations.

```json
{
  "schema": "devkit-dev-stand/v1",
  "stands": [
    {
      "kind": "desktop-dev",
      "module": "shells/desktop/scripts/dev/stack.ts",
      "export": "createDesktopDevStack",
      "restartPaths": [
        {
          "path": "shells/desktop/src-tauri",
          "restarts": "native app rebuild and relaunch"
        },
        {
          "path": "packages/desktop-runtime",
          "restarts": "desktop runtime"
        }
      ]
    }
  ]
}
```

## Landing phases

1. **Exclusive checkout lock (`apply` only):** Canonicalizes `checkoutRoot`, hashes it with `sha256Hex`, opens `<lockDir>/<sha256>.lock` (`O_RDWR | O_CREAT | O_NOFOLLOW`, `0o600` under a `0o700` state directory defaulting to `$XDG_STATE_HOME/stitchdevkit/batch-land-locks` or `~/.local/state/stitchdevkit/batch-land-locks`), and takes a kernel `flock`. Holder metadata (`pid`, `host`, `label`, `startedAt`, `checkoutRoot`) is written directly inside the locked descriptor, and the lock file is never unlinked on release so concurrent waiters always contend on the same inode. Contending runs wait up to `waitMs` (default `0`) and otherwise return `status: "locked"` with the parsed `lockHolder` metadata. Read-only `--check` never acquires the lock.
2. **Preflight (zero writes):** Verifies every ancestor and target via `lstatOrNull` and `resolveThroughExistingAncestor` before hashing, refuses symlinks and non-regular files, verifies every `replace` and `remove` live SHA-256 against `expectedSha256`, verifies every `add` target is absent, and checks every staged source file and optional `sourceSha256`. Any refusal stops the batch with `status: "refused"` before a single byte is written.
3. **Dependency ordering, stand restart discovery and sensitive-prefix warnings:** Parses only JS/TS extensions (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`) using `moduleSpecifiers` and runs a deterministic Kahn topological sort placing exporters before importers (breaking `type-only` edges before `runtime` edges on cycles). Loads any declared dev stands from `.devkit/dev-stand.json` (or auto-discovered `devkit.desktop-dev.ts`) fail-closed, appends `stand-restart` warnings naming the stand and restarted components, and appends non-duplicate `sensitive-path-prefix` warnings for extra paths outside stand declarations.
4. **Pre-write checks (`formatCheck` / `beforeWriteChecks`):** Executes structured `argv` commands (no shell invocation) via `runFiniteCommand` (`ambientEnvironmentWithoutInspector()`, `descendants: "terminate-after-leader"`). `passPaths` defaults to `"staged"`, passing staged absolute file paths filtered by optional `extensions`; when `passPaths !== "none"` and no files match, `skipWhenNoMatchingPaths` (default `true`) records `skipped-no-matching-paths` without invoking the tool. Any failure stops with `status: "format-refused"` before a single byte enters the checkout.
5. **Check mode (`check: true` / `--check`):** Returns `status: "checked"` with `writeOrder`, `brokenCycles`, `warnings` and any `beforeWriteChecks` results without locking or writing to the checkout.
6. **Staging and private rollback backups:** Creates missing parent directories via `mkdirExactMode(..., { recursive: true, mode: 0o755 })` and stages each `replace`/`add` payload into a sibling `.devkit-land-<pid>-<uuid>.tmp` file via `writeFileExactMode(..., { mode, flag: 'wx' })`. When `postLandChecks` are declared, originals of every `replace` and `remove` target are copied (`0o600`) inside a private `0o700` `withRunScratch` directory before commit.
7. **Pre-commit re-verification and atomic commit:** Re-runs `lstat` on every `replace` and `remove` target immediately before commit. Commits `add` via atomic `link`+`unlink`, `replace` via atomic `rename`, and `remove` via `unlink` strictly after all writes succeed.
8. **Post-land checks and third-party-safe rollback:** Executes declared `postLandChecks` (default `passPaths: "landed"`, passing only `replace` + `add` checkout-relative paths — never deleted `remove` paths — so linters and project plugins run against real checkout paths and delete-only or non-matching batches skip cleanly). On any check failure, timeout or spawn error:
   - Inspects every committed target with `lstatOrNull` **before** hashing.
   - Any file edited, removed, recreated or replaced by a symlink/non-regular entry by a third party after landing is left untouched and named in `rollback.skippedThirdParty`.
   - Unchanged `replace` and `remove` targets are atomically restored with their original POSIX modes; unchanged `add` targets are unlinked and empty `createdDirs` are removed bottom-up with `rmdir` (never `rm -rf`).
   - Restored files receive a monotonic `utimes` pass so file watchers reload the restored bytes, `observers` are not invoked, and the run returns `status: "check-failed-rolled-back"`.
9. **Monotonic timestamp pass and observer verification:** When all post-land checks pass (or none are declared), advances `mtime` on every written file in `writeOrder` (`pass: 1`) and verifies declared `http`/`command` observers with retouch recovery. An `observer-failed` result never rolls back valid landed files.

## Usage examples

### CLI workflow

```bash
node_modules/.bin/devkit land prepare \
  --checkout ./workspace \
  --staged ./staged-copy \
  --remove packages/backend/src/obsolete.ts \
  --out ./batch-manifest.json

node_modules/.bin/devkit land apply \
  --checkout ./workspace \
  --staged ./staged-copy \
  --manifest ./batch-manifest.json \
  --check

node_modules/.bin/devkit land apply \
  --checkout ./workspace \
  --staged ./staged-copy \
  --manifest ./batch-manifest.json \
  --label "feature-worker" \
  --wait-ms 5000 \
  --format-check '{"name":"biome-format","argv":["node_modules/.bin/biome","format"],"extensions":[".ts",".tsx",".json"]}' \
  --post-land-check '{"name":"biome-check","argv":["node_modules/.bin/biome","check","--error-on-warnings"],"extensions":[".ts",".tsx",".json"]}' \
  --verify-url http://127.0.0.1:4173/health \
  --expect v2 \
  --forbid SyntaxError \
  --json
```

### Programmatic API

```ts
import {
  landPreparedBatch,
  prepareBatchLandManifest,
  resolveAffectedWorkspaces,
} from 'stitchdevkit/batch-land';

const { manifest } = await prepareBatchLandManifest({
  checkoutRoot: '/path/to/checkout',
  stagedRoot: '/path/to/staged',
});

const affected = await resolveAffectedWorkspaces({
  checkoutRoot: '/path/to/checkout',
  paths: [
    ...manifest.replace.map((entry) => entry.path),
    ...manifest.add.map((entry) => entry.path),
  ],
});

const report = await landPreparedBatch({
  checkoutRoot: '/path/to/checkout',
  stagedRoot: '/path/to/staged',
  manifest,
  lock: { label: 'batch-worker', waitMs: 5000 },
  formatCheck: {
    name: 'biome-format',
    argv: ['node_modules/.bin/biome', 'format'],
    extensions: ['.ts', '.tsx', '.json'],
  },
  postLandChecks: [
    {
      name: 'biome-check',
      argv: ['node_modules/.bin/biome', 'check', '--error-on-warnings'],
      extensions: ['.ts', '.tsx', '.json'],
    },
  ],
});
```

## Verification

Regression coverage is split across focused suites under `packages/sdk/test/`:
- `packages/sdk/test/batch-land-manifest.test.ts` — manifest schema, path/collision invariants and `prepareBatchLandManifest`
- `packages/sdk/test/batch-land-order.test.ts` — relative and monorepo workspace dependency ordering and `type-only`/runtime cycle breaking
- `packages/sdk/test/batch-land-apply.test.ts` — preflight drift refusal, `--check` zero-write mode, atomic commit, pre-commit `lstat` re-check and `EEXIST` add protection
- `packages/sdk/test/batch-land-observers.test.ts` — live dev-server ordering, HTTP `500` negative control, missed-watcher retouch recovery and command observers
- `packages/sdk/test/batch-land-cli.test.ts` — `devkit-land` subprocess CLI behavior, argument parsing and human report formatting
- `packages/sdk/test/batch-land-checks-rollback.test.ts` — pre-write format refusals with zero writes, post-land check failures and timeouts with third-party-safe rollback (preserving concurrent edits and third-party symlinks and advancing restored `mtime`), and skip-when-no-matching-paths on delete-only and non-code batches
- `packages/sdk/test/batch-land-lock-workspaces.test.ts` — inter-process exclusive checkout lock contention and `--wait-ms` queueing, segment-boundary `warnPathPrefixes`, `resolveAffectedWorkspaces` transitive reverse dependents, and end-to-end integration with `devkit-quality client-source-names`
- `packages/sdk/test/batch-land-stand-restarts.test.ts` — `.devkit/dev-stand.json` and `devkit.desktop-dev.ts` stand discovery, `DesktopDevStack` `lockfiles` / `cargoLockFiles` / `restartPaths` warnings on `apply` and `apply --check`, `--warn-prefix` non-duplication, multi-stand / `launchd` support, and negative controls (unrelated paths and stand-free checkouts)
- `packages/sdk/test/batch-land-stand-refusals.test.ts` — schema validation and fail-closed `stand-declaration-invalid` refusals (corrupt JSON, symlinks, missing/throwing/ambiguous/malformed modules, and unreadable declarations under an unprivileged account)
