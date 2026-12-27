---
title: Consumer accountability
description: Self-verification, a single gate attestation and receipt schema 5 without a consumer registry.
type: architecture
status: active
created: 2026-08-09
updated: 2026-12-07 12:06 +04:00
---

# Consumer accountability

An installed release is verified by `verifyInstalledRelease({ root })` in one of two explicit modes:

- **Origin-suite mode (`.devkit/dependencies.json` present):** the signed record in the receipt
  is checked with a key the machine approved, is not revoked, names the sha256 of the archive, and the archive in place
  matches it (`receipt-layout`, `origin-key-unavailable`, `release-record-corrupt`,
  `release-foreign-key`, `release-signature-invalid`, `release-revoked`, `archive-missing`,
  `archive-mismatch`, `pin-points-elsewhere`).
- **Registry npm mode (`.devkit/dependencies.json` absent and at least one root, workspace or standalone boundary `package.json` declares `stitchdevkit` without a `file:` specifier):**
  every declaring `package.json` (including independent non-workspace release boundaries such as `scripts/release/package.json`) must pin the same exact semantic version in one dependency section,
  every boundary's `bun.lock` must lock that exact version in the matching section with a valid npm SRI integrity hash and no stale or conflicting copy,
  and `node_modules/stitchdevkit/package.json` for every declaring manifest must resolve inside the consumer root and match that exact version
  (`npm-manifest-unreadable`, `npm-spec-invalid`, `npm-version-not-exact`, `npm-version-mismatch`,
  `npm-lockfile-missing`, `npm-lockfile-invalid`, `npm-lockfile-mismatch`, `npm-package-missing`,
  `npm-installed-version-mismatch`). No local `.tgz` archive or `/etc/stitchdevkit/origin-profile.json` is required.

The consumer's tests no longer hold a literal digest:
the approval is a signature (in origin-suite mode) or the exact pinned semver and lockfile integrity (in npm mode),
not a value a person edits on every upgrade. The dependency state
in `inspectSelf` — `verified`, `stale` or `unverified` — is taken only from the local attestation
written by a gate run.
The updater has structured `--json` output with `result.mode`, `staleReferences` and
`digestScan`. Exit 1 by itself does not permit updating the pin: the wrapper parses the result,
and approving a new digest stays a separate review, not a regex over the error text.

The accountability API lives in `stitchdevkit`. The library does not know consumers:
each consumer owns its own `.devkit/gate.json` and `.devkit/gates.json`, plus
`.devkit/dependencies.json` when using `origin-suite` mode (npm consumers omit `.devkit/dependencies.json`).

Of these files, `.devkit/gate.json` (and `.devkit/dependencies.json` in `origin-suite` mode) live in Git. An attestation is the result of one run in one working tree:
committed, it becomes a claim that every later clone inherits without running
anything, and its timestamps turn every local run into a diff. So the declared
`attestationPath` must be in `.gitignore`, and `consumer:doctor` refuses with a blocking finding
while the file is tracked.

## Evidence is addressed by content, not by position

`verification` in the receipt holds only `sourceDigest` and a reference to the attestation. It deliberately holds neither a commit
nor a clock: a receipt that names `HEAD` cannot be true about the commit
that contains it — binding to a position required a second, machine commit whose
only meaning was to say which commit the first belongs to. A digest has no such regress:
it describes bytes, so the claim travels inside the very commit it
speaks about, and a repeated `devkit:verify` after the commit rewrites nothing.

## Consumer-owned inputs

`.devkit/gate.json` is optional for standard repositories. When `.devkit/gate.json` is absent
(`ENOENT`), `resolveConsumerGateDeclaration` derives a deterministic wave-based gate from
`package.json` `scripts` (requiring at least `check` and `test`): `db:generate` (if present) →
parallel wave (`check`, optional `lint`, and `bun devkit quality check` when a non-minimal
`.passport.json` exists and `scripts.lint` does not already invoke `devkit quality check`) →
`test` → `build` (if present), writing its attestation to `.devkit/gates.json` and hashing
`package.json` and `.passport.json` without requiring `.devkit/gate.json` on disk. If
`.devkit/gate.json` exists and is unreadable, symlinked, or invalid, the resolver fails closed
without falling back to defaults.

When present, `.devkit/gate.json` overrides the derived defaults with one explicit declaration:

```json
{
  "schemaVersion": 1,
  "commands": ["bun run gates"],
  "impact": { "excludedPaths": ["docs/**"] },
  "attestationPath": ".devkit/gates.json"
}
```

The impact contract is stated as exclusions. Any unclassified path affects the
gate by default: a missed new directory leads to an extra run, not to a false pass.
The gate declaration is deliberately not excluded from the digest — a change of the command or the impact policy
changes the verified experiment itself.

A multi-package repository can declare structured `steps` instead of a flat `commands` list,
with optional `wave`, `maxConcurrency`, `sharedInputs`, and per-step `inputs`:

```json
{
  "schemaVersion": 1,
  "maxConcurrency": 3,
  "sharedInputs": ["package.json", "bun.lock", "packages/shared/**"],
  "steps": [
    { "name": "quality", "command": "bun run quality:check", "wave": 1 },
    { "name": "pkg-a", "command": "bun run --cwd packages/a test", "wave": 2, "inputs": ["packages/a/**"] },
    { "name": "pkg-b", "command": "bun run --cwd packages/b test", "wave": 2, "inputs": ["packages/b/**"] }
  ],
  "impact": { "excludedPaths": ["docs/**"] },
  "attestationPath": ".devkit/gates.json"
}
```

- `commands` is derived automatically as `steps.map(step => step.command)` when `steps` is declared
  (if both appear together, they must match identically so schema parsing is idempotent).
- `maxConcurrency` (`1..32`) and `sharedInputs` require `steps`. Step names must be unique;
  either every step specifies `wave` (`1..1000`, non-decreasing) or none do.
- Input patterns must be non-negated POSIX relative paths without leading `/`, `\`, `.` or `..`
  segments. Scoped `step.inputs` additionally reject catch-all globs (`**`, `**/*`, `*`); whole-tree
  steps simply omit `inputs`.

Receipt schema 5 lists the canonical suite manifest, the additive `releaseOrigin` provenance,
managed dependencies, their artifact manifests and all `packageFiles[]` where a dependency is declared.
Internal provenance binds the suite/source/release digests and the producer key id; an explicit GitHub
fallback is marked separately. Historical schema-5 receipts without the field read as `null`.
Self-inspection first verifies
the exact seven-file suite and binds every dependency manifest to its canonical entry. One package can belong to the root and
to an isolated tooling boundary without workspace scanning or path heuristics.

## Source identity and gate identity

`sourceDigest` covers the whole Git tree except the controller-owned receipt and attestation. It
answers whether the verification describes the consumer's current tree.

`gateDigest` additionally applies the consumer-declared `impact.excludedPaths`. It answers
whether a change could have affected the gate. A docs-only change can require a cheap rebind
to the new `sourceDigest` without running the commands again.

⚠️ `impact.excludedPaths` in `.devkit/gate.json` and `impact.ignoredPaths` in `project-config.ts`
look alike, but answer **different** questions and need not match:

| declaration | question | consumer |
|---|---|---|
| `gate.json` → `impact.excludedPaths` | can a change alter **the result of the local gate** | `canonicalSourceDigest`, local attestation reuse |
| `project-config.ts` → `impact.ignoredPaths` | does a change require **a release** | `assessReleaseImpact`, `no-op` vs `release` |

A path can need no release and still affect the gate: a change to a document under `docs/**`
has no reason to be deployed, but earlier gate evidence cannot be reused after it. The reverse also
happens. So a difference between the two lists is not a desync to be "aligned", but two
independent decisions of the consumer; aligning them blindly would weaken one of the checks.

The `staleReferences` report is filtered by `gate.json`, because its lines are work **before
the gate**.

## Verification and reuse

`verifySelf({ root })` takes a filesystem lock on the attestation, runs the declared commands
at most once and atomically binds all managed dependencies to one evidence.
A parallel verifier waits for the first and reuses the published result.

**Local verification is a developer tool, not a release gate.** The gates run
in the live working tree, and their green is warm by nature: it can rest on a stale
`node_modules` state that a clean machine will not have. So a release is not gated
by this evidence at all: the engine always runs the gates on the candidate — the only stand whose
coldness is a property (git worktree, linked env, frozen install), not a
declaration. A local imitation of the candidate was implemented and withdrawn: a snapshot without `.git`
broke gates that call git; `.env` was not copied; the run ate gigabytes in `/tmp` — a second
stand is always worse than the first one, which already exists.

Local reuse is a developer cache. It is permitted when all of these match at once:

- the current `gateDigest`;
- the exact set and order of commands;
- runtime identity: Bun and its version;
- the canonical digest of the stored attestation.

Integrity is checked against the original wire payload before Zod parsing and defaults. So
a signed v1 attestation without `runtimeProbe` keeps its original digest; `null`
is normalized only after a successful check. New attestations are published as schema 3 (with the field
`quality` — the Quality witness, see consumer-adoption). The reader reads only schema 3: schema 2, after
the tamper digest check, reads as absent evidence and requires a new run, schema 1 is rejected
with `gate-attestation-retired`; there is no reading of two schemas at once.

The refusal reason is returned as text, so an unexpected rerun does not turn into
an unexplained boolean. After the commands have run, the digest of the inputs is computed again and must
match the pre-run `inputDigest`. Drift raises `gate-source-changed-during-run`, does not publish
the attestation and keeps the earlier record. Even a successful formatter/codegen does not prove a check
of its own new inputs: after a source change a full gate on a stable tree is needed.
Generated outputs that the gate does not read as inputs are declared explicitly in
`impact.excludedPaths` or ignored by Git. Exclusions do not exclude source inputs.
An attestation without an equal `inputDigest` reads as earlier evidence, but requires a new full
run before reuse: an earlier post-run digest by itself does not prove the inputs were stable.

A failed or interrupted gate publishes no evidence. A successful attestation is written
through a temporary file + atomic rename and holds the commands, runtime identity, timestamps,
exit codes and its own canonical digest. Logs are not part of the evidence: reuse decisions do not
depend on them, and stdout can contain secrets.

### Parallel waves and component-scoped step reuse

When `.devkit/gate.json` declares `steps`, `verifySelf` normalizes distinct wave numbers to
contiguous `1..W` for `run-progress/v1` and executes waves in ascending order via the shared
bounded wave runner (`packages/sdk/src/wave-runner.ts`):

- A wave with a single executing step (or `maxConcurrency: 1`) runs directly via `runTerminalCommand`
  in the caller's process group with inherited stdio so TTY colour and prompts stay intact.
- A wave with multiple executing steps runs concurrently up to `maxConcurrency`, sets
  `DEVKIT_WAVE_CONCURRENCY` in child environments, isolates each step in its own process group with
  `descendants: 'terminate-after-leader'`, streams `[stepName] ` line-prefixed output to `stderr`
  (keeping `devkit verify --gate` JSON on `stdout` intact), and cancels siblings fail-fast on the
  first failure (marking cancelled siblings `skipped` in `run-progress/v1` and waiting for all
  in-flight process groups to settle before finishing).

Each step gets a fail-closed `stepDigest` (`packages/sdk/src/accountability/step-digests.ts`) that
includes file content hashes and the executable bit (`mode & 0o111`):

- Whole-tree steps (no `inputs`) hash every non-excluded file and never claim files out of
  `unclassifiedFiles`.
- Scoped steps (`inputs` declared) hash their step specification, matched `step.inputs`,
  `sharedInputs`, `.devkit/gate.json`, and all `unclassifiedFiles` (non-excluded files matched by
  neither `sharedInputs` nor any scoped step's `inputs`). Adding or modifying an unclassified path or
  toggling an executable bit shifts `stepDigest` fail-closed.

When a prior schema 3 attestation has `inputDigest === gateDigest`, matching `toolIdentity`, and a
matching `stepResults` entry (`name`, `command`, `stepDigest`, `devkitVersion`), `planStepReuse`
(`packages/sdk/src/accountability/step-reuse.ts`) reuses that step (`status: 'reused'`, closed as
`skipped` in `run-progress/v1`) and runs only changed steps. Before publishing the updated schema 3
attestation (including `stepResults`), `verifySelf` checks that both `gateDigest` and all
`stepDigests` remained stable during the run (`gate-source-changed-during-run`).

`QualityWitness` attribution across parallel waves uses a per-step `DEVKIT_GATE_STEP_TOKEN` written
into witness records by `recordQualityWitness`:

1. A witness carrying a matching `stepToken` is attributed strictly to that step.
2. A witness without `stepToken` (e.g. a task runner stripping the environment) in a single-step
   wave is attributed to that single step.
3. A witness without `stepToken` in a multi-step parallel wave still satisfies `attestation.quality`
   for the current run, while every step in that wave records `qualityWitnessed: false`.

Carrying `QualityWitness` forward from a reused step requires `prior.quality.witnessed === true`,
matching `devkitVersion`, matching checkout `realpath`, matching `.passport.json` SHA-256 digest,
and — for a scoped witnessing step — proof that no non-excluded file under `.passport.json`
`rules.scan.roots`, `biome.json`/`biome.jsonc`, or `.devkit/plugins/**` changed outside the
witnessing step's inputs, and no TypeScript lies in a folder the passport does not declare. Any check failure invalidates reuse of that witnessing step so it executes
fresh.

## Local gate freshness receipt

The freshness receipt answers one question: did the last full gate prove exactly this working
tree. It is read by `devkit quality gate-status [root] [--json]`: exit `0` — `gate: fresh`,
`1` — `gate: STALE` (a file changed, was added or removed, an executable bit or a symlink target
changed, the receipt is missing or corrupt), `2` — arguments, not Git, no state root, an I/O error.

The receipt lies outside Git, in the state directory of the checkout's owner, and stores a manifest of every file:
kind, sha256 of the content, executable bit. The key is the sha256 of the checkout's realpath.

### Whose receipt it is and where it lies

The receipt belongs to the account that owns the checkout. All writers and the reader find
it with one function `resolveGateFreshnessStore` (`packages/sdk/src/gate-freshness-store.ts`) from
facts visible to each of them: the checkout and its owner.

| who | where the receipt is |
|---|---|
| the process that owns the checkout | `$XDG_STATE_HOME/stitchdevkit/gate-freshness/`, otherwise `$HOME/.local/state/…` |
| another account (root under `sudo`) | `<owner's home from getent passwd>/.local/state/stitchdevkit/gate-freshness/` |

Root writing on behalf of the owner hands over to the owner (`lchown`, without following a link) every
level it created and the file itself. Directories `0700`, receipt `0600`, the mode is set at creation.
An already existing `stitchdevkit` or `gate-freshness` that is not the owner's directory (a directory
of another uid, a symlink) is the refusal `gate-freshness-store-not-owners` with the path; root does not write into it.

Boundary: root sees only the owner's `~/.local/state`, not their `XDG_STATE_HOME`. An owner with
a relocated `XDG_STATE_HOME` reads root's receipt only where they coincide. Root without `sudo`
in someone else's checkout runs into Git's own owner check (`dubious ownership`, exit `2`): Git
trusts the checkout of the account from `SUDO_UID`.

### Who writes the receipt

- `bun run gates` (DevKit) — after a green full run, from the snapshot taken before the stages: an edit
  of the checkout during the run reads as stale. A selective run writes its receipt under the mode
  `selective`, which `gate-status` reads as stale because it asks for a whole gate, and never
  replaces a whole receipt of the same tree.
- `verifySelf` (`devkit verify --gate`) — only when the gate was executed, from the tree after the
  commands. A reused attestation does not write the receipt: `gateDigest` does not account for the executable
  bit that the receipt accounts for, so a tree after `chmod` passes reuse although no gate
  saw it, and `gate-status` honestly stays `STALE`.
- Nobody inside a release of a consumer: `DEVKIT_GATE_SKIP_FRESHNESS_RECEIPT=1` (a gate run in a temporary copy) or
  a set `DEVKIT_RELEASE_STATE_ROOT` (a consumer's release, an external gate) cancel the write
  (`gateFreshnessReceiptWaived`): the candidate is a temporary copy, and the receipt would name a directory
  that does not exist after the release.

A receipt that could not be written is printed with its reason and does not turn the gate red. A file name
not in UTF-8 is named in the refusal (`gate-freshness-path-not-utf8: bad\xff.txt …`).

## Inspection states

`inspectSelf({ root })` runs nothing and returns the state of each dependency:

| state | meaning |
|---|---|
| `verified` | artifact, source identity and gate attestation match |
| `unverified` | there is no verification yet, or the artifact has no source provenance |
| `stale` | source, gate inputs, commands, runtime or the attestation reference changed |
| `needs-update` | a reserved API state for a managed dependency that requires a new suite version |
| `invalid` | the package spec, manifest or archive checksum violates the receipt contract |

In `origin-suite` mode, an artifact counts as valid only if every declared package file holds exactly one
dependency spec, it is a `file:` reference to a manifest-controlled archive, and the SHA-256
of the archive matches the manifest. In `npm` mode, it counts as valid only if every declaring
`package.json` across root, workspaces and standalone boundaries pins the same exact semantic version
in one dependency section, every boundary's `bun.lock` locks that exact version and section with a
consistent npm SRI integrity hash, and each resolved `node_modules/stitchdevkit/package.json` inside
the consumer root matches that exact version.

`doctorConsumer` separates blocking update prerequisites from advisory target-adoption
checks. The presence of the exact managed package set, lockfiles, the verification entrypoint and an intact
target suite is mandatory; a direct read-only Quality gate can be added by the migration itself.
Stale verification does not block an update, which atomically invalidates the evidence anyway,
but an invalid artifact always forbids continuing.

## Scope of the proof

The attestation proves the tree, the declared commands and the Bun identity. External services and
global tools enter the contract only through the gate's own commands. A failed
gate publishes no evidence. The attestation does not replace release rehearsal and production probes:
it is a proof of the source/gate inputs, not of a running production runtime.
