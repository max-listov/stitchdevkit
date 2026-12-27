---
title: The product release contract
description: The release unit version, immutable delivery and observable placement on top of the Release Engine.
type: architecture
status: active
created: 2026-09-12 17:12 +07:00
updated: 2026-12-26 05:40 +04:00
---

# Product release

`ReleaseUnitSchema` declares an independently versioned unit: `application`, `package`
or `suite`. Repository and project membership are not derived from paths. A `suite` lists
member manifests that match the main manifest by number; the other kinds have no
members. The only editable source of the version is the `version` field of the main manifest.
Derived runtime copies are not edited.

The manifest also declares `release: { kind, audience, migration }`. `kind` is `patch`,
`minor` or `breaking`; breaking requires a non-empty audience and migration actions.
A compatible minor is allowed without migration notes. After 1.0 breaking requires a major;
in 0.x a unit explicitly chooses `zeroMajorBreaking: 'minor' | 'major'`.
SemVer precedence ignores build metadata. A new publication must be strictly
newer than the previous publication of this unit; a retry does not change the number.

An application unit may explicitly choose the calendar strategy:

```ts
versionStrategy: { kind: 'calendar' }
```

When `timeZone` is omitted it defaults to `UTC`. `UTC` is the convention across the entire
family: a release version date is a machine-ordered identifier, not human display time, so
moving the operator's time zone never alters version dates or requires editing product
repositories (document stamps read the operator's zone separately from the owner file).
`devkit quality check` enforces this convention through the `non-utc-release-version-zone`
rule (ceiling 0), flagging any non-`UTC` calendar `versionStrategy.timeZone` literal and any
secondary non-`UTC` release/version-day timezone literal written outside the release engine.

Then the only allowed form is `YYYY.MM.DD.N`: a real Gregorian date with padded
month/day and a positive decimal sequence. The comparison is numeric over the four components,
so `.10` is newer than `.2`. `planCalendarVersion` receives an explicit `instant`, converts it into
the strategy's IANA timezone (`UTC` by default) and chooses the next sequence among the already existing versions
of that date. The resulting number is first written into the committed manifest, and prepare, retry,
publication and rollback only read it; passing midnight does not replan the candidate.
The planner does not reserve the number separately: the atomic authority is kept by the registry lock, and a
race of two committed candidates with one number ends in an immutable conflict before rollout.

Calendar versioning is not derived from the current date and is not enabled automatically. Package and
suite keep SemVer; an application without `versionStrategy` also keeps the previous SemVer
contract and `zeroMajorBreaking`. After the first publication a unit cannot switch its version scheme —
calendar to SemVer and back: preflight and the registry refuse with `product-version-strategy-conflict`.
A timezone is not a scheme: `YYYY.MM.DD.N` is ordered the same whichever zone the date
was chosen in, so migrating a product from a regional zone to `UTC` leaves existing registry
publications installable by version (`selectInstallPublication` compares `productVersionStrategyKey`
rather than `versionStrategy.timeZone`, naming any other differing fields on
`deployment-install-publication-unit-mismatch`), and the next release is published beside the
previous ones. A version that would be no greater than the last
published one refuses before the write: `planCalendarVersion` with `product-version-behind-published`
(the new zone is further west and it is still yesterday there; the release is repeated when the day of the
last publication arrives in that zone), preflight and the registry with `product-version-must-increase`. The
calendar impact stays an independent `patch | minor | breaking` with the same audience/migration check, but does
not try to encode compatibility in a numeric bump.

## A DevKit update without a runtime change is not a product release

A DevKit update changes the receipt, the archive and the package files. The engine distinguishes such a change
from a change of what the application executes: the package carries `devkitRuntimeGraph.digest` — the sha256 of
the files reachable from `stitchdevkit/runtime` and `stitchdevkit/release-transition` by relative imports, and of
the exact versions of the packages they import. A receipt of schema 6 keeps the value as `runtimeGraphDigest`,
and `doctor` (`runtime-graph`) checks it against the archive.

The impact assessment (`classifySuiteAdoptionPaths`) compares the receipts of the active commit and the
candidate:

| Receipt of the active → of the candidate | Paths of the receipt, archive, package files and lock |
|---|---|
| one and the same release, or the same `runtimeGraphDigest` | tooling: the paths do not count as runtime; if nothing else changed, the plan is `no-op` with the reason `devkit-tooling-only` |
| the digest differs | runtime: the same paths count as a change of what is executed, and the plan is an ordinary release |
| the digest is named on neither side (schemas 4 and 5, a release before 0.227) | runtime: "not proven unchanged" |

Product code (`src/**`) or `scripts/release/**` changed together with the update remains a change and
is released in the ordinary way; tested by `release/test/suite-adoption-rename.test.ts`.

## Naming the release before the node gate

The `deploy` of an application with a product release names the release before the node's gates check it
(`prepareProductReleaseVersion`, `product-version-preparation.ts`), on the project's branch:

| State | Result |
|---|---|
| The manifest version's tag is on `HEAD` and the composition matches | `current` — nothing changes |
| There is no tag for this version | `tagged` — an annotated tag on `HEAD` |
| The tag is on an earlier commit, the delivery is the same, the composition is the same as in the tag (or a release without a composition) | `unchanged` — the engine rolls out the published identity: the release source is the tag's commit, not HEAD (`publishedDeliveryCommit`), so a commit outside the delivery on top of the tag does not spend a number |
| The delivery is the same, the composition differs, a calendar unit | `bumped` — the next number; the notes are the parts of `## Unreleased` for these components, and without them a section `Publish selected components: …` (under the journal heading, and if `## Unreleased` exists but has no notes for these components, right after it) |
| The delivery changed, a calendar unit | `bumped` — the next `YYYY.MM.DD.N`, the notes of `## Unreleased` (the shared ones and `### <component>` of the selected components) → `## <version> — <date>`, a `chore(release)` commit of only the manifest and the changelog, a tag |
| The delivery changed, a calendar unit, and the superseded version failed before serving on this deployment | `bumped` — naming inspects the target deployment read-only (`product-superseded-state.ts`), proves the superseded version attempted deployment and never served, returns its `## <version>` notes under `## Unreleased` (merging preambles and deduplicating `### <component>` headings while removing the dead section), and names the next version with `carriedNotesFrom` in `PreparedProductReleaseSchema` and the `release.named` progress event |
| The delivery changed, a calendar unit, there are no notes for these components under `## Unreleased` and the superseded version is not proven failed-unserved | refusal `product-notes-missing-or-ambiguous: <next> — "## Unreleased" has no notes for the delivery changed since <version> …` before the first write and before `admitNaming` |
| The delivery changed, a SemVer unit | refusal `product-version-not-bumped`: the number is a person's decision |

The new texts are computed before the first write, and a refusal leaves the tree as it was. The notes are
judged by the same `productReleaseNotes` as at the node (`product-changelog.ts`): an empty section and a
placeholder like `TODO` are not notes. The journal is computed before `admitNaming`, because new notes are a
new commit and a new gate. The first line of the refusal (the progress stream and the node journal keep it up
to 400 characters) names the next and the replaced version, its tag and sha, that nothing was written, and what
to do. The second line is the relation of the replaced version to the release this deployment serves (`serving`
naming — the identity the planner has already read: contains it, does not contain it, serves nothing; not
read — for `actions` or when the served commit is not in this repository), the target deployment state when
inspected (`verified`, `running`, `not-attempted`, `unknown`), the components without notes and the commands
after the edit; after that the lines and notes of its section.

Automatic carry-forward is strictly fail-closed and runs only when the target deployment does not contain the
superseded tag (`serving.relation` is `lacks` or `none`, so the normal happy path after a served release adds
zero SSH calls) and either `## Unreleased` has no notes for the selected components or `## <version>` holds
carriable notes unchanged since its tag commit (preventing stranded notes on component expansion/switch or
when a small fix note was added under `## Unreleased`, while leaving manual changelog edits untouched).
Carry-forward happens only when all four target deployment facts prove `failed-unserved`:
1. `product-release-registry.json` is readable and valid, has no SHA mismatch or foreign version holding the
   superseded SHA, and has no verified target for `(unitId, version)` (every artifact target for that version,
   if present, is still listed in `unverifiedTargets`, protecting multi-target registries);
2. no lifecycle receipt exists at `state/runtime/receipts/<sha>.json` (unreadable/corrupt is `unknown`);
3. `state/runtime/control/active.json` does not name `<sha>` (unreadable/corrupt is `unknown`);
4. `state/runtime/attempts/<sha>-*.json` contains at least one completed `failed` attempt for a deployment
   command (`auto`, `deploy`, `bootstrap`), no `verified`, `running`, or `abandoned` attempts, only safe
   recoveries (`not-needed` or `rolled-back`, refusing `manual-required` and `unavailable`), and no
   `runtimePublication.status` of `attempted`, `published` or `unknown` (`rehearsed` attempts from
   `prewarm`/`rehearse` are allowed beside a failed deploy attempt).

Boundaries of automatic carry-forward: a version that served and was later rolled back is classified as
`verified` and never carried; a pre-admission failure that recorded no attempt on the deployment is
`not-attempted` and requires manual recovery; hosted `--actions` transport does not inspect the target node
(`unknown`) and stays fail-closed; recomposing an unchanged delivery (`sameDelivery === true`) does not carry
notes; deployments with separate registries do not observe one another's publications, so sharing one release
unit across independent deployments requires one authoritative registry or manual note handling; an unclosed
code fence, a synthetic `Publish selected components:` section, a placeholder, duplicate headings or more than
one `release-tasks` block across `## Unreleased` and `## <version>` are never carried. `unchanged` and the
choice of the release commit (`publishedDeliveryCommit`) are judged by one rule: the tag is on `HEAD` or on
its ancestor, and the delivery has not changed since.

`release:check` (`assertProductReleaseTreeReady`) runs offline without inspecting the target deployment: for a
calendar unit whose manifest version has a tag and whose delivery changed since the tag (a new untracked file
in the delivery also counts), notes under `## Unreleased` pass as `unreleased`; when `## Unreleased` is empty
but the superseded version section holds carriable notes (`canCarryVersionNotes`), the offline check returns
`superseded` with a warning (`⚠`) explaining that `deploy` will carry those notes only if the target
deployment proves the superseded version failed and never served, so `devkit verify --gate .` on a post-failure
fix commit does not block without manual changelog edits; when neither `## Unreleased` nor the superseded
section holds carriable notes (missing section, placeholder, synthetic `Publish selected components:` stub,
unclosed code fence, or duplicate `release-tasks` blocks inside the superseded section), `release:check`
refuses with `product-notes-missing-or-ambiguous`. Without a tag the manifest version's section is required.
The check has no selection of components, so it judges the whole `## Unreleased` section: parts for other
components only pass it, while naming with these components will refuse.

Only a commit that has proven the consumer's own gate gets a name. Before the first write
(`tagged`, `bumped`) naming calls `admitNaming(source)`; `prepareDeploymentCandidate` passes to it
`candidateGateProof` (`accountability/attestation-check.ts`) with the version of the executing DevKit (the same
function `checkerVersion` with which Quality writes its witness). The proof is an attestation at the path
`attestationPath` of the gate declaration (by default
`.devkit/gates.json`), written by `devkit verify --gate .`: either a Quality witness of the same DevKit version
is recorded, or — when the candidate commit's own `.passport.json` blob is classified as a minimal
identity/presentation passport (the same classifier `devkit doctor` uses, read from the commit object rather
than the working tree) — the attestation records a single verified non-`unknown` DevKit version matching the
executing DevKit across `stepResults` and `devkitVersion`; plus the currently declared commands and runtime,
a stable source, and a `gateDigest` equal to the digest of the commit's own checkout (`commitGateDigest`: the
same files, exclusions and order; the files are exported from git objects through an index of its own, so line
endings and filters are set by the commit's own attributes, and the working tree and the repository's index are
not read). Otherwise `release-gate-unproven: <code>:
<cause>`, and nothing is written. `current` and `unchanged` write nothing and ask nothing.
A unit's version commit that is named again with another composition is proven by itself or by the
commit it stands on; a new version commit must stand on a proven `HEAD`.
`verifySelf` does not reuse a run whose witnessed or recorded DevKit version differs from (or is unknown to)
the executing DevKit.

Boundaries: rollback and a `--dirty` release are not named. Changes outside the root (a root below the
repository root) and the `impact.excludedPaths` paths are not read or proven by the gate. The DevKit version
comparison catches `node_modules` that diverged from the lockfile: an ordinary DevKit update changes the files
the gate reads anyway. An error introduced by the bump itself (the number in the manifest and the changelog) is
caught by the node gate.
The commit and the tag go to `origin` together with the branch, if there is a remote. A repeat of the same
commit is `current`; the number does not change. For selected components the annotated tag contains the
canonical JSON `product-candidate-composition/v1`: the unit, the version and the sorted composition. Another
composition gets a separate calendar identity. Historical plain tags are not rewritten.

### Preparation before native capture

The public command `deploy prepare` and the API `prepareDeploymentCandidate(config, request)`
use the same planner, naming and its gate admission as an ordinary deploy. The command returns
`PreparedProductReleaseSchema` (`prepared-product-release/v1`) with `sha`, `tag`, `version`,
`unitId`, `components` and the naming status. It may create and push a commit/tag;
it does not run gates, capture or runtime activation. The source must be committed.

For a release from source, naming reads the consumer receipt from the actual HEAD and checks
the signed record and the archive object against the target node's origin before writing the version or the
tag. The branch and the tag are pushed in one atomic push. A hosted product deploy accepts a prepared
SHA at the tip of the published branch. Deploy and prewarm check the exact delivery SHA before the handoff,
and restore repeats the check at the moment the archive is read.

```bash
bun run deploy prepare --component backend --component web --out /tmp/prepared-candidate.json
```

`--local` selects the local transport for both commands; `--force-full` sets the whole
allowed composition instead of a `--component` list.

## Three different facts

| Fact | Source |
|---|---|
| The name of the delivery | manifest version, tag namespace, the substantive changelog section |
| The composition | `ReleaseIdentity`, shipping digest, artifacts per target, the source SHA of each output |
| The running release | the active runtime manifest, verified processes, the attempt and the verified receipt |

`shippingPaths` explicitly includes all of the unit's source code, lockfiles, dependencies, build scripts
and templates able to change the delivery. The manifest and the lockstep members are included automatically.
Git modes and blob identities enter the digest. The engine derives the expected build input IDs from the
selected plan providers (or all project providers without a plan) and the declared buildData
in portable mode. The unit does not repeat this list. A standalone preflight receives an explicit
`buildInputIds` beside the fingerprints; an incomplete or excessive set is rejected.
The expected IDs are never derived from measured fingerprint keys. The unit declaration also
enters the shipping digest. Unchanged outputs of a selective composition keep their previous SHA/digests.
This is a check of the declared inputs, not a proof of hermeticity of an arbitrary build:
the read boundaries and portable artifacts are controlled by the existing build-input pipeline.

`inspectProductRelease` reads only immutable committed source, local refs and an explicitly
declared registry. It does not run a build, does not write files and does not change Git. The results:
`ready`, `retry`, `unchanged`, `refused`, `unknown`. A missing/malformed/unreadable registry
means unknown, not an empty list. A missing manifest, notes or a contradictory tag is a refusal.
The registry is the declared authority of publication; local tags do not by themselves prove the
absence of publications on another machine.

Changes outside the shipping paths with the same delivery return `unchanged` and the original
published identity. They do not require a bump and do not rebind the old version to a new
docs-only SHA. For the deploy of such a check the returned published SHA is used.
A new SHA with a changed delivery under a published number is rejected before the build.

## The registry and the existing engine

`inspectProductReleaseReadiness` collects independent prerequisites in one read-only
answer: committed source, the runtime manifest for an application, the registry, the candidate and the tag.
The absence of a registry does not hide the absence of a tag. Inside the candidate the check stays
fail-fast: a damaged manifest does not allow claiming that its notes or shipping
declaration are correct. No read creates a registry or a Git ref.

The source bundle carries only the declared product tag together with the exact branch ref.
The name is derived from the manifest of the committed SHA. On the receiver the objects are first imported
without ref updates, then the advertised tag and its peeled commit are checked; the final fetch
updates the branch and the tag atomically, without force and without auto-following other tags. An annotated
tag keeps its object identity. A missing tag, a wrong source and a conflicting existing tag are refusals,
not a reason to rewrite history. Unversioned and snapshot declarations keep their path;
a product release requires committed source.

The first preflight is measured in `prepareOperations`. The repeated preflight after the build,
the hashing of outputs and the publication are measured separately in `artifactOperations` with the IDs
`product-preflight`, `product-output-hashing`, `product-publication`. An unknown number of
bytes stays `null`; measurement does not disable the repeated identity check.

The registry is a `product-release-registry/v1` document, not a second attempt journal. It is explicitly
initialized through `initializeProductReleaseRegistry`; read/preflight never create an
empty replacement for a missing authority. `publishProductRelease` serializes writers with the existing
kernel flock and atomically records one identity per `unit × version`. It does not perform Git,
npm publication or deploy. The calling package/suite authority passes a measured artifact
after its own gates and the check of the exact tag through `assertProductReleaseTag`.
Initialization installs a synced file without overwriting an existing one;
the parent directory is provisioned in advance. A publication is confirmed after file sync,
atomic rename and parent-directory sync. An unchanged retry repeats the file/directory sync,
including the undetermined outcome of a previous write. A sync error does not become success.
The shared `durableFiles` from the package root is used by origin publication too. Fault injection
checks the order and the refusal, not the physical behaviour of a drive on power loss.
This is the supported local Linux registry adapter; an external registry passes the same facts
through its own authority, but is not replaced by a local guess. Between independent nodes there must
be one authoritative registry writer, not a separate empty registry on every node.
The authoritative history is not truncated: the growth of the registry is the history of publications. The
delivery of a transition reads the registry as data, not as stage diagnostics — the node returns a projection
`sha → version`, not the file itself, so no consumer depends on the registry's size.

One artifact target pins the platform/architecture/runtime and the output digests. A repeat of
the same target with other bytes is forbidden; one more declared target is added atomically.
Neither the source SHA nor `ReleaseIdentity.digest` is called a digest of binary bytes.

`project.productRelease` connects the check directly to `prepareReleaseSources`,
before install/gates/build. The engine requires an already existing tag of the exact committed SHA;
dirty snapshots in this mode are not a product release. After a successful build
the engine measures the output trees, records the delivery in the registry and carries the evidence into
`.release.json` and the runtime manifest. Changing a published candidate through reprepare
is forbidden. Copied and process-bound reused outputs keep their previous SHA and digests.

Publishing a composition **does not mean** a successful activation or a successful overall rollout.
On an activation refusal, the existing recovery returns the previous active version;
the new delivery stays published, and a retry gets a new attempt of the same number.
A rollback uses the previous retained manifest and registry identity, records a separate
attempt and passes the existing readiness probes of compatibility with the current database. It does not
roll SQL back automatically and does not rewrite the history of publications.

Version evidence is available in the existing runtime inventory, attempts, lifecycle events,
verified receipts/events and publication runs. Freshness and the check of a live process are provided by the
inventory/observer, not by the tag. A package without a runtime has no invented mandatory production host.

`apps list` / `apps status` and the TUI show the product version beside the process's actual SHA
only when the live binding is verified and its outputs are part of the published composition.
A divergence of outputs gives degraded; an unknown observer does not get a confirmed version.

## Minimal connection of an application

The shared `SemanticVersionSchema` and `compareSemanticVersions` are in
`packages/sdk/src/semantic-version.ts`; the product layer contains no second SemVer comparator.

Engine preparation is split into source resume/install/gates, safe output reuse,
build execution and finalization. `prepare.ts` binds source preparation to the build,
the shared types lie in `prepare-types.ts`. Side effects are performed in the order:
product preflight → source/gates → build → validation → product publication → metadata
→ runtime binding. The presence of gates, prewarm or a retained candidate does not bypass these guards.

The canonical application manifest is root `package.json`:

```json
{
  "version": "2026.11.25.1",
  "release": { "kind": "minor", "audience": [], "migration": "" }
}
```

Both semantic (`1.0.0`) and calendar (`YYYY.MM.DD.N`) versions live in root `package.json`, keeping
one version source for the product. Private internal workspace subpackages keep no `"version"`
field unless explicitly declared as independent release lines under `rules.workspaceVersions.allow`
in `.passport.json` (`devkit quality workspace-versions`). `ReleaseUnitSchema` requires
`manifest: 'package.json'` for every `kind: 'application'` unit and refuses any other manifest
path at declaration time. Applications and static sites with a `runtimeManifest` that omit
`productRelease` receive a `release:check` warning unless they declare
`productReleaseNotApplicable` with a reason. A `defineApp` project declares neither: without `release` in
`package.json` and without `CHANGELOG.md` it is released by its commit ([small-apps.md](small-apps.md#the-version-of-a-release)).

An unversioned application may enable the calendar strategy with the next committed release without
rewriting history. A prepared but unpublished SemVer candidate is not a registry
fact: it is replaced by a new committed calendar manifest/tag before the release starts. If a unit already
has even one publication, switching is forbidden; a migration requires a new unit identity, not
rebinding the previous numbers.

In the existing `defineReleaseProject`:

```ts
productRelease: {
  unit: {
    id: 'example-app',
    kind: 'application',
    manifest: 'package.json',
    tagPrefix: 'v',
    changelog: 'CHANGELOG.md',
    shippingPaths: ['src', 'scripts', 'bun.lock'],
    targets: ['linux-x64'],
    members: [],
    zeroMajorBreaking: 'minor',
  },
  target: 'linux-x64',
}
```

The registry file is a fact of the node, not of the declaration: the node answers it as
`<deployment root>/state/runtime/product-release-registry.json` when the project is bound to it.
State roots and addresses are not part of a generic unit. The existing component graph, probes, transport and database policy are kept.
An independent CLI declares its own id/manifest/tagPrefix. A suite lists `members`.

1. Declare the full shipping scope and the required build inputs for the unit.
2. Get the replacement bytes through `planProductVersionEdit` and apply them as a reviewable diff.
3. Apply the generated `memberManifests` to the suite's derived manifests.
4. Check the candidate through `inspectProductRelease` on the exact committed SHA.
5. Run the existing gates and record the tag on this SHA in the allowed release workflow.
6. Run the ordinary engine deploy with `project.productRelease`.
7. Read `manifest.productRelease` through the existing active runtime inventory after live verification.

The publication steps are performed only with a separate release authorization. Preparing the diff
and checking do not get such permission automatically. Package/suite publishers use
the same schemas/preflight/registry functions with their own gates; the public library need not
import a private tool to comply with this format.

Regressions: `packages/sdk/release/test/product-release.test.ts` and
`packages/sdk/release/test/product-release-engine.test.ts`.

## Description of the source release

`ReleaseContentSchema` (`stitchdevkit/release/artifacts` and browser-safe `stitchdevkit/release/artifacts/browser`) keeps the
description of the source release separately from `ProductPublicationSchema`: the first answers
what the author releases; the second, which immutable artifacts are published and deployed.
The version number, the source SHA and the release unit are shared; the description does not replace runtime
verification.

A package/suite owner declares `releaseUnits: ReleaseUnit[]` in the root `package.json`.
An application uses the already declared `productRelease.unit`. When `.passport.json` is
committed at `sha`, it supplies `identity.repositoryId` and is validated fail-closed (including
against any explicit `repositoryId` passed by the caller); public source checkouts without
`.passport.json` may pass `repositoryId` explicitly (for example `declaration.forge.repository`
in `runLibraryRelease`), while omitting both fails closed. Manifest, changelog and notes come
only from the same SHA. The manifest may be named differently and lie in a nested directory. Each
unit has its own version and version strategy; a suite checks lockstep members. No consumer
registry listing repositories and paths is required.

`readDeclaredReleaseContent({repositoryRoot, sha, repositoryId?})` pins a package/suite declaration;
`readProductReleaseContent({repositoryRoot, sha, unit, repositoryId?})` an application declaration.
`conductPublication` accepts `repositoryRoot` (and optional `repositoryId`) and pins the description before the first stage.
For a remote provider observer an already frozen `releaseContent` is passed in
`PublicationCandidateDeclaration`; the CLI accepts `--release-content <JSON>`.
`--release-intent <JSON>` carries over the existing sealed set of work items. A suite publisher
pins the description in the transaction state; an application in the metadata, the attempt and the receipt.
A wrong SHA/version/unit, paths, lockstep versions and missing author notes
of the declared release refuse before publication side effects.

The shared payload looks like this (the values are an example of the shape):

```ts
{
  releaseContent: {
    status: 'declared', schema: 'release-content/v1',
    repositoryId: 'example/widget', sha: sourceSha,
    units: [{ unit, version: '1.2.3',
      manifest: { path: unit.manifest, sha256: manifestDigest, bytes: manifestBytes },
      changelog: { path: unit.changelog, sha256: changelogDigest, bytes: changelogBytes },
      notes: { status: 'declared', text: 'Author-owned changes for this version.' }
    }]
  },
  releaseIntent: sealedReleaseIntent
}
```

`node-release-runs-read` and `publication-runs-read` return the saved
`releaseContent` and `releaseIntent`, including after the next release. The notes already
contain an immutable snapshot; the references `{path, sha256, bytes}` allow checking the
source files separately when reading the source. WorkItems stay in `releaseIntent`, distinguishing `none`
and `not-provided`; task closing dates are not used to compute the composition.

Records of previous forms are moved into the evidence epoch archive and are not read. A release before 0.217.0
and an operator run without a source carry `unavailable/source-not-captured`. A new producer without a release
unit reports `release-unit-not-declared`; without a sent
snapshot, `producer-not-declared` or `source-not-captured`. This is an explicit absence of the
description, not the full content of a confirmed release. `empty` and `not-declared`
notes are distinguishable when investigating the source, but do not pass publication preflight for a
declared unit. Optional old fields stay readable.

### Plain-text changelog summary (`summary` and `summaryPolicy`)

Each changelog version section may open with a single plain-text summary paragraph (10–300 characters,
no markdown links, raw URLs, backticks, headings, lists or placeholders) before the detailed bullet
list, optionally preceded by a fenced `release-tasks` metadata block. `readChangelogSections` extracts
this paragraph into `ChangelogSection.summary` while preserving the full section body in `notes`, and
`ReleaseUnitContentSchema` carries it as an optional `summary` field.

The paragraph says why the release happened: what was wrong or missing, and what a person has now. One
to three sentences are enough, without file names or internal terms, because it is read aloud when the
release goes out. The bounds are `CHANGELOG_SUMMARY_MIN_CHARS` and `CHANGELOG_SUMMARY_MAX_CHARS`
(`packages/sdk/release/src/release/changelog-summary.ts`); a short paragraph that says this is complete.

A reader older than 0.334.0 refuses a record whose paragraph is longer than its own bound, so readers of
release records are updated before a project writes a longer one.

`ReleaseUnit.summaryPolicy` defaults to `'required'` across the fleet and may be set to `'optional'`
per release unit. Under `'required'`, `assertReleaseContentNotes`, `assertProductReleaseTreeReady`,
and `prepareProductReleaseVersion` refuse missing summaries (`release-content-summary-missing`) on
new releases while keeping historical reads and first-install (`deploymentInstall`) compatible. Under
either policy, a summary paragraph that is present but violates the plain-text or length constraints
is refused (`release-content-summary-invalid`). When preparing a calendar version commit,
`productVersionCommitMessage` prefers a valid changelog summary over the first bullet item.

`devkit quality check` asks the same question in its `changelog` step: it reads the product release
unit from the project's declaration in a child `bun`, as `devkit doctor` does
(`readDeclaredProductUnit`, `packages/sdk/src/release-declaration-read.ts`), runs
`assertProductReleaseTreeReady` on the working tree and reports a summary refusal as the deploy words
it, at the line of its section. The tree check's other refusals (notes not written yet, a version the
strategy does not read) say whether the tree is due for a release now and belong to `devkit check`; a
declaration the check cannot read is reported rather than taken for a project without a release.
Every refusal about the notes ends with `Next: devkit check`.

A version the manifest names before its tag exists is released as named: the deploy reads its notes
from `## <version>`, and `## Unreleased` is read only when the manifest's version already has its tag
and the delivery changed since (naming). A changelog that renamed `## <version>` to `## Unreleased`
under an untagged manifest version is refused with `release-content-notes-not-declared`, which names the
unit, the version and the section it reads.

### Public Keep a Changelog 2.0.0 standard

Public library changelogs share one browser-safe pure validator (`packages/sdk/release/src/release/public-changelog.ts`,
`validatePublicChangelogSection`, `extractChangelogRelativeLinks`, `rewriteChangelogRelativeLinks`) alongside
its filesystem and GitHub Release layer in `stitchdevkit/release/library` ([release-library.md](release-library.md)):

- **Section vocabulary (`PUBLIC_CHANGELOG_SECTION_HEADINGS`):** `⚠️ Breaking changes`, `Security`,
  `Highlights`, `Added`, `Changed`, `Deprecated`, `Removed`, and `Fixed` (configurable via `allowedHeadings`).
  `### ⚠️ Breaking changes` must be first when present; `### Security` must precede feature and fix sections;
  `#### <Area>` subheadings are permitted inside `### ` sections (empty `####` headings are refused).
- **Markdown safety:** CommonMark and list-indented (4+ space) fenced code blocks are masked cleanly;
  unclosed code fences (`unclosed-code-fence`) and duplicate `## <version>` headings (`duplicate-version-section`)
  are refused; HTML comments outside code blocks are stripped before checking substantive content.
- **SemVer calibre and breaking audience:** breaking markers (`### ⚠️ Breaking changes`, `^#{2,6}\s*⚠`,
  lines leading with `Breaking` / `Who must act`, and non-empty `### Removed`) must live under
  `### ⚠️ Breaking changes` (not under `### Fixed`/`### Changed` — `breaking-outside-breaking-section`).
  Under `### ⚠️ Breaking changes`, `requireBreakingAudience` demands at least one `**Who must act:** <audience>`
  line (multiple paragraphs separated by blank lines are allowed) and at least one bullet item. Under
  `enforceVersionCalibre`, breaking changes and non-empty `### Removed` are refused in patch bumps for
  `0.y.z` (`y >= 1`) and `>= 1.0.0` (`breaking-in-patch`), and in `>= 1.0.0` minor bumps (`breaking-in-minor`).
- **List hygiene, language and soft warnings:** blank lines directly splitting sibling top-level bullets
  (`split-bullet-list`) and Cyrillic text (`non-english-cyrillic`) are errors. Soft warnings (`severity: 'warning'`,
  never failing the gate) flag top-level bullet headlines longer than 300 characters (`bulletLengthSoftLimit`,
  measuring the first line with markdown link URLs stripped to `[label]`), bare or backticked unlinked
  `docs/...md` paths (`unlinked-doc-path`), and unlinked `ADR NNNN` references (`unlinked-adr-reference`).
