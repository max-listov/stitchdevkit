---
title: StitchDevKit consumer template
description: Minimal consumer boundary for one-command exact-SHA production releases.
type: architecture
status: active
created: 2026-08-09
updated: 2026-11-12 19:04 +07:00
---

# Consumer template

Consumer keeps one canonical root declaration and one deploy path:

```text
package.json
bun.lock
devkit.config.ts          # short declaration (`export default defineApp({ ... })` from `stitchdevkit/app`)
.passport.json            # repository identity and environment domains (`domain.sites[]`)
.github/workflows/deploy.yml
.devkit/gate.json         # optional consumer-owned gate declaration; never synthesized by updater
.devkit/dependencies.json # schema 6 (origin-installed consumers; npm consumers omit)
.devkit/archives/*        # installed origin archive; outside git, restored by `devkit restore .`
```

Root scripts:

```json
{
  "quality:check": "devkit-quality check",
  "gate": "<consumer gate chain>",
  "devkit:verify": "devkit verify --gate .",
  "release:check": "devkit-release check",
  "deploy": "devkit-release deploy"
}
```

When `"devkit:verify": "devkit verify --gate ."` is declared alongside `.devkit/gate.json` (or the default `check` and `test` scripts), a separate `"gate"` script is optional.

Canonical `devkit.config.ts` (production release and local `devkit-dev` stand from one file):

```ts
import { bunApi, defineApp, nextApp } from 'stitchdevkit/app';

export default defineApp({
  id: 'shop',
  roles: {
    api: bunApi({ dir: 'apps/api', dev: { memoryMb: 512 } }),
    web: nextApp({ dir: 'apps/web', dev: { memoryMb: 1536, after: ['api'] } }),
  },
  env: { secret: ['SESSION_SECRET'] },
  state: ['data'],
});
```

Bind each target node once on the release machine (never store host names, runtime roots or ports
in the repository):

```bash
devkit-release bind production --node <ssh-alias>
devkit-release explain
devkit-release check
devkit-dev up
```

No `scripts/release/runner.ts` or separate `scripts/release/package.json` is needed: `devkit-release`
generates the runner from `devkit.config.ts` and `devkit-dev` starts the local systemd stand from the
same file. Existing repositories still on `scripts/release/project-config.ts` or
`scripts/releases/declaration.ts` can run `devkit-doctor .` for a tailored migration patch to
`devkit.config.ts`. For low-level escape hatches (`defineManagedApplicationRelease`), see
`docs/architecture/managed-deployment.md` and `examples/bun-systemd-nextjs-release.ts`.

The update is `devkit consumer-update .`: the issuer is the machine's Wire node, so no script names
one. A project does not keep an update script of its own; `doctor` names the ones copied from an
earlier layout (`devkit-update`, `quality:update`, `release:materialize`, `scripts/devkit-verify.ts`)
with the command that removes each.

## A release boundary with a package.json of its own

`scripts/release` may have its own `package.json` and `bun.lock` beside a workspace root that holds the
same StitchKit. Two rules then apply to it together, and neither alone says what to rebuild:

1. Code of the project inside the boundary that imports a package the suite installs for itself
   (`stitchkit`, `ky`; `zod` at the range the suite asks of the project's own copy) declares it there, at the suite's exact version
   (`devkit-application-undeclared-import`; `devkit consumer-update . --align` writes the declaration).
   A package only DevKit imports needs no declaration.
2. The program the runner is built from reaches one installation of StitchKit. A shared file outside
   the boundary that imports `stitchkit` brings the root's copy into the program beside the boundary's
   own, and the Darwin packer refuses two. `doctor` check `stitchkit-installations` names the first
   chain of imports (`file:line`) that reaches each installation; the way out is to move the shared
   code inside the boundary and import it from there.

## Consumer gate declaration

`.devkit/gate.json` is consumer-owned executable policy. It names the real package scripts that
prove this repository; DevKit never writes it. Without it, `devkit-verify --gate`, `devkit-doctor`,
the first installation and every update run the default gate of the `package.json` scripts
(`check` and `test`, with `lint`, `build` and `db:generate` when present). A repository with a
different policy, or without those scripts, declares it — `devkit gate-declaration . --scripts check,lint,test`
writes it from scripts `package.json` declares, and a first installation that has neither answers
`adoption-required` before anything is written, with exactly that command — or by hand using the strict contract
documented in `docs/architecture/consumer-accountability.md`; the canonical shape is:

```json
{
  "schemaVersion": 1,
  "commands": ["bun run gate"],
  "impact": {
    "excludedPaths": []
  },
  "attestationPath": ".devkit/gates.json"
}
```

The exact commands and impact boundary belong to the consumer. When the declaration is absent or
invalid, `devkit consumer-update` returns `mode: "adoption-required"` before staging, install or file
mutation and points back to this section. It never creates an empty declaration or synthetic gate
evidence.

### Historical reference records

`devkit consumer-update` reports active outdated pins in `staleReferences`, including their
replacement when the verified suite supplies one. These require an edit before follow-through.
It reports old observed identities separately in `historicalReferences`, with a purpose and
reason, without a replacement. History alone neither produces action-required exit 3 nor blocks
the update's quality and integrity verification.

The canonical record roles are Markdown under `docs/backlog/done/` with `status: done`, Markdown
under `docs/research/` with `type: research`, and text/JSON task evidence under
`docs/evidence/<task>/`. A documentation root may be nested. Unknown metadata and source code
remain active; placing a TypeScript config under research or evidence does not make it history.
Executable modules, including MDX, remain active even when a declared record glob matches them.
Only `.md`, `.json`, `.jsonl`, `.log`, and `.txt` records can receive a historical purpose;
duplicate, malformed, or aliased frontmatter does not establish a canonical Markdown role.
Architecture and current task documents are not excluded. None of these classifications removes
files from the gate input or rewrites their bytes.

For a different record layout, declare its purpose in the consumer-owned `.devkit/gate.json`:

```json
{
  "schemaVersion": 1,
  "commands": ["bun run gate"],
  "referencePurposes": [
    {
      "paths": ["records/releases/**"],
      "purpose": "historical",
      "reason": "Immutable observations of previous published releases"
    }
  ]
}
```

A declaration whose paths hold source kept as it ran (a reproduction of an old incident, not code the project runs) says `"recordedSource": true`; its glob then covers `.ts` and other executable files too, and no update rewrites a retired package name in them. Without it an executable file never counts as history.

This is a record-purpose declaration, not `impact.excludedPaths`. An undeclared path remains
actionable. The updater retains observed old identities in its receipt for repeat diagnostics;
an active old pin still blocks doctor and produces action-required after installation.

## Layout conventions

These four rules are not correctness requirements — a consumer that breaks them still releases.
They exist so one instruction fits every consumer instead of being rewritten per repository, and
`consumer:doctor` reports each of them. Their content is yours; only shape and naming are fixed.

**1. Declare the component graph as data.**

```text
✅ scripts/release/component-graph.json     # any tool can read it
❌ scripts/release/component-graph.ts       # requires executing consumer code to read
```

A graph in TypeScript buys type checking at authoring time, but only if it derives values instead
of restating them. A file that imports the schema and then writes every id as a string literal
pays the cost without the benefit, and closes the door to any tool that inspects the declaration
from outside. Both forms pass the same `ComponentGraphSchema.parse`.

**2. Name every canonical script, even when it wraps one command.**

```json
✅ { "quality:check": "devkit-quality check" }
```
```json
❌ // .devkit/gate.json invokes the binary directly and package.json declares nothing
   { "commands": ["devkit-quality check"] }
```

The gate and a developer must reach the same command by the same name. When the command exists
only inside the gate declaration, a local run and a gated run are two different things that drift
apart on the first edit.

**3. Use the canonical names.** `gate` is the ordinary owner-tree gate chain. `release:check`
bootstraps only the suite-owned runner and asks DevKit to capture current staged, unstaged and
non-ignored untracked bytes into a temporary worktree outside the repository. There it restores
or installs exact dependencies, regenerates code, runs every release gate and every release build.
It never reads production, publishes source or creates release evidence; its JSON result is
explicitly non-transferable. A green summary names untracked bytes because they are not published.
A custom `release:check` is never overwritten by the updater and is a blocking doctor finding with
the exact replacement command.

Derived files are judged, not rebuilt: `devkit-quality check` in the gate refuses a materialised
rule that no longer matches what the package ships and names the command that writes it again
(`devkit-quality plugins <directory>`). No committed report and no `release:materialize` exist;
A partial engine layout (some of `release:check`, `release:prepare`
and `scripts/release/runner.ts`, not all) is a blocking doctor finding rather than a guessed script
rewrite, and a project-owned deploy layout is preserved.

**4. Keep the version out of the release boundary.**

```ts
✅ identityFiles: ['bun.lock', 'scripts/release/bun.lock', '.devkit/dependencies.json']
❌ identityFiles: ['.devkit/archives/stitchdevkit-0.2.26.tgz']
```

The archive is outside git and its name carries the version. `package.json` and `bun.lock` inside
the boundary are excluded from this rule: the updater rewrites them, and their `file:` specs name
the version by construction.

`runner.ts` only calls `runReleaseProjectCommand({ declaration, projectRoot, args: Bun.argv.slice(2) })`
(or the project keeps no runner file and invokes `devkit-release`). Project-specific
commands, components, processes, database policy, probes and paths live in `project-config.ts`.

The engine has a hard phase barrier: `commands.generate` completes before gate proof/execution,
and all selected gates complete before component builds begin. Gate `dependsOn` therefore names
gate IDs; build `dependsOn` names build IDs only. A build must never repeat a gate ID to express
the already-guaranteed phase barrier.

**`commands.install` must materialise every install boundary the receipt names — and everything
`prepareCache.candidatePaths` declares.** A gate command that installs a boundary from inside the
gate wave is a race by construction: the wave is parallel, and a sibling command reads the
directory that install is still writing. One consumer's `scripts/release` boundary was installed
by a wave command and passed only while stale local state hid the ordering; the first genuinely
cold execution failed. The engine validates declared `candidatePaths` on entry, so a boundary the
install command does not create refuses the release rather than caching a hole.

```ts
✅ install: { executable: 'bun', args: ['run', 'install:boundaries'] }
   // "install:boundaries": "bun install --frozen-lockfile && cd scripts/release && bun install --frozen-lockfile"
❌ gates: { 'release-check': { args: ['run', 'release:check'] } }
   // ...where release:check begins with `cd scripts/release && bun install`
```

**Gate commands never mutate shared state.** Installs, codegen that writes outside dependency
directories, formatters with `--write` — none of these belong in the validate wave. Cold gate
verification enforces this: a gate that edits its own inputs in the snapshot fails verification
instead of attesting a tree that never existed.

```ts
componentCommands: {
  gates: {
    'db-generate': {
      executable: 'bun',
      args: ['run', 'db:generate'],
      phase: 'prepare',
      dependsOn: [],
    },
    'backend-check': {
      executable: 'bun',
      args: ['run', 'backend:check'],
      phase: 'validate',
      dependsOn: ['db-generate'],
    },
  },
  builds: {
    'backend-build': {
      executable: 'bun',
      args: ['run', 'backend:build'],
      dependsOn: [],
    },
  },
},
prepareCache: {
  id: 'dependencies',
  keyFiles: ['bun.lock', 'package.json', 'scripts/release/bun.lock'],
  candidatePaths: ['node_modules', 'scripts/release/node_modules'],
  statePath: 'caches/prepare',
  minimumColdPreparationDurationMs: 5_000,
},
processes: [{
  name: 'example-frontend',
  cwd: 'packages/frontend',
  executable: 'packages/frontend/server.js',
  outputs: ['packages/frontend/.next'],
  runtimeStatePaths: ['packages/frontend/.next/cache/images'],
  stateRootEnv: [],
  logs: {
    out: 'logs/frontend-out.log',
    error: 'logs/frontend-error.log',
    combined: 'logs/frontend.log',
  },
}]
```

`component-graph.json` declares `databaseInputs` separately from runtime components. A sealed
non-DB plan emits typed `skipped-no-impact` migration evidence; schema, migration, generator,
lockfile or unknown changes continue through the complete DB safety path. Probes may declare
same-phase `dependsOn`; independent ready probes execute concurrently and unknown/cyclic edges
fail before activation.

By default migrations run after candidate builds. A project whose builds read the database —
prerendering frontends — declares `database.ordering: 'migrate-before-build'` in
`project-config.ts`; the lifecycle then migrates (safety scan and maintenance verdicts first)
between gates and builds, and the receipt records the ordering and each migration's admission
basis.

For compatibility-aware releases, declare exact `compatibilityVerdicts` on the command migration
adapter. Every pending migration must be classified `online-compatible` or
`maintenance-required`; changing its bytes invalidates the verdict. A maintenance-capable database
also declares the complete DB process inventory and typed surface/quiesce/backup/recovery hooks.
DevKit then owns `enter → quiesce → verified backup → migrate → activate → verify → exit`, keeps
maintenance active after any post-mutation ambiguity and records the full interval. Do not put
nginx, systemd or backup assumptions in DevKit: those mechanics stay inside the consumer
capability.

Adopting a new DevKit suite is one command from here, then one edit. The issuer is the machine's own
Wire node; the native owner takes the verified suite from it and applies it:

```bash
devkit consumer-update . --dry-run
devkit consumer-update .
```

`--check` (or its synonym `--dry-run`) verifies the target suite locally and changes nothing. The
issuer, not the command line, decides which suite and origin are trusted: `devkit consumer-update`
accepts `<root>`, `--issuer` (only to name another node than the machine's), `--version`, `--align`,
`--check`, `--json` and, on a first adoption of several installation boundaries, `--install <file>`, and refuses
anything else by name (`--install` is never a bare boolean flag). Ordinary updates and a first adoption of one root already run `bun install` and take no `--install` flag: without `--install`, a first adoption declares
DevKit in the `devDependencies` of the root `package.json`. The
origin, trust key, tag and digest flags belong to the standalone updater a downloaded suite carries
(`devkit-update`), described in the consumer adoption guide. The update stages and verifies
the bytes, applies the transaction and installs at every boundary the receipt names. It never edits
a pin: it names the file, line and stale value, and exits non-zero until you update it.

Keep the version out of this repository so an upgrade stays one edit:

```ts
// identity: name the receipt, not the versioned archive it points at
identityFiles: ['bun.lock', 'scripts/release/bun.lock', '.devkit/dependencies.json', '.devkit/gate.json']
```

Do not restate `version`, `sourceSha`, `archive` or a digest by hand, and do not name the version
in prose docs: the live release is the signed record in `.devkit/dependencies.json`, verified against
the key the machine approved. A test that wants to pin the installed release reads it with
`verifyInstalledRelease` instead of copying a digest.

The archive in `.devkit/archives/` is not committed. On a clone run `devkit restore .`: it copies the
archive from the machine's origin, refuses a revoked release and a record the machine's key does
not verify, and checks the bytes against the digest the record signs. Leave `.devkit/archives/` alone
otherwise: a file there that is not the installed archive refuses the update by name. A failed
transaction restores its controlled previous bytes, and an incomplete installation requires an
explicit first-adoption path rather than inferred ownership.

**Moving from an earlier installation.** The updater reads consumers that run 0.295.0 or later. A
project on 0.239.0–0.294.x moves in two steps with the node's controller:
`devkit consumer-update . --version 0.295.0 && devkit consumer-update .`; without `--version` it is
refused with `consumer-update-source-too-old` and that command. A release before 0.239.0 is not a
target this controller starts, and a receipt of a schema before 6 is not read by this generation.

**Declare what your own code imports.** DevKit now installs its own StitchKit, Zod, Ky and the rest of
its dependencies, and your application keeps whatever versions it chooses. If your code imports one of
those packages without declaring it in the same installation boundary — it worked because the old
layout hoisted it — declare it yourself at the version that was installed (`bun add zod@<version>`);
otherwise the import depends on how the package manager happens to lay DevKit's copy out. `overrides`
or `resolutions` on a package DevKit depends on are refused, by the updater before it writes and by
`doctor`, with the manifest and key named: declare your version instead of overriding DevKit's.

The updater rewrites what the receipt owns. Whatever else pins the suite stays yours, in two
shapes. File **names** carrying a version — `candidate.identityFiles` above, pinned names in
parity tests — fail closed with `ENOENT` while hashing candidate identity, but not until the next
release; the updater lists them as `staleReferences`. Pinned **digests** — `sha256`, `sourceSha`,
`suiteDigest`, `manifestSha256` in evidence tests — cannot be listed that way, because the file
name in those lines is already correct and only the value is stale; the report covers the digests
of the suite being replaced, and anything pinned from a version already gone from the tree
surfaces as a failing test instead. Update both before running the gate.

Never derive a pinned digest from the vendored manifest to stop that test failing. A test that
compares the manifest against itself is a tautology: it stays green through exactly the vendor
substitution it exists to catch. Updating the value by hand is the point of the pin, not a cost
of it.

The digest appearing in two places is not one value written twice, and the difference is what
makes the pin worth its upkeep. The receipt and the manifest prove the vendored suite is
**intact** — that its three files are the ones its own manifest describes, unaltered. They cannot
prove it is the suite you **approved**, because a substituted suite arrives with its own perfectly
consistent manifest. The pin is the only declaration that lives outside the artifact under test,
so it is the only one a substitution cannot bring with it.

That is why collapsing the two into a single source would not remove a duplicate: it would remove
the only external statement and keep the self-consistent one. If the upgrade rhythm ever makes the
edit feel mechanical, the thing to change is the rhythm, not the check — a value confirmed by hand
twenty-five times is a check that fired twenty-five times, not a ritual.

`bun run devkit:verify` runs the declared gates in the working tree and binds the receipt. It is
a developer tool, not release evidence: local green is warm by nature — it can rest on leftover
`node_modules` a clean machine will not have, which once let a consumer release for days on gates
that had never really run. The release therefore never reuses it: gates execute on a bench whose
coldness is a property rather than a claim — the candidate itself, or the hosted runner of the
Actions run driving this very release, whose evidence binds to the exact SHA and run id.

It binds by content, never by commit. The receipt records the source digest and the attestation
it belongs to, so the statement travels inside the very commit it describes and running the
verifier again afterwards rewrites nothing — one product change stays one commit. Keep the
declared `attestationPath` out of Git (`.gitignore` it, `git rm --cached` it once); it is one
machine's record of one run, and `consumer:doctor` refuses while it is tracked.

Normal product release is only `bun run deploy` plus optional scope/transport flags. Which
transport the bare command takes is declared once in `project-config.ts` —
`transport: { default: 'actions' }` for a team that wants every release visible as one GitHub
Actions run. Suite verifier, doctor and `devkit consumer-update` run only when adopting a new DevKit
suite. Per-release receipts, append-only attempts and maintenance receipts live under production
runtime state; no release-evidence commit is created. Physical old-release removal runs from a
durable locked GC intent after the verified terminal result.

For operator stage detail, consume the `logArtifact` reference carried by a retained lifecycle
event and call the owner runner's `release-log-read` with its cursor, digest and attempt ID plus
bounded `--max-bytes/--max-lines` pagination. Never expose the underlying attempt-log basename as
an application API and never add an SSH `cat`/caller path fallback. Missing or corrupt detail is a
typed observation outcome; the attempt and receipt remain the release verdict.
Parse success with the exported strict `ReleaseLogArtifactSliceSchema`: its top-level
`schemaVersion`, `artifactType`, artifact/digest and invocation/attempt/stage/ordinal identities
are the canonical wire shape. Do not map the removed nested `reference` CLI shape in consumer code.

Render the release timeline from lifecycle `payload.plannedStages`: it is present on the first
production `running` event and remains unchanged for the invocation. Treat `null` as historical
evidence without a published plan, never as a deployment with zero stages.

Two workflows coexist and never fire together: `release-watch.yml` is the WITNESS — every
direct deploy dispatches it automatically when the project declares a mirror, it live-tails the
release from production state and renders the verdict, executing zero release work.
It resolves the exact attempt through the engine-owned bounded invocation index and reuses one
short-lived multiplexed SSH connection; retained attempt history therefore does not increase
observer lookup work.
`deploy.yml` is the EXECUTOR fallback — dispatched only by an explicit `--actions` deploy (an
operator box that cannot reach production, or a hosted execution record on demand); an
actions-run is its own surface, so no mirror is dispatched for it.

The Actions canon ships as `deploy.yml` beside this README: one workflow run per release. The
run checks out the exact SHA, prewarms production source/install/generate while executing source
gates on its own cold hosted checkout, records both overlapping intervals, then calls the same deploy entry
with `--dispatched`: verified bundle transfer, one internal auto lifecycle, fresh verification
and one rendered stage summary. The engine accepts the run's gate evidence only when it binds
to the exact SHA and to this very run, so gates run once per release; a direct or `--local`
deploy carries no such evidence and executes gates on the candidate instead.
