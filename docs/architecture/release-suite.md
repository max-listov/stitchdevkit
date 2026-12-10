---
title: Release suite
description: The format of the single lockstep wave of StitchDevKit, the fail-closed rules for building it and the stages that publish it.
type: architecture
status: active
created: 2026-08-09
updated: 2026-12-06 12:51 +04:00
---

# Release suite

`bun run pack:release <output> [vX.Y.Z]` works only from a clean committed tree.
It discovers the full `packages/*` workspace set, checks the single package
identity, the root/package versions, the supply contract (the `devkitSupply` marker, exact pins, recorded
imports) and the equality of versions. When
a tag is passed, the exact tag→HEAD is checked as well. Each tgz is built through the
package's artifact API, and its packed package.json is checked after packing.

Every declared `bin` must be inside the package, be a single regular
file with execute permissions and start with a Bun shebang at the first byte. The check reads
the archive before install, because a package manager may fix the permissions and hide the defect.
The release smoke installs the single artifact into a separate consumer and runs the full
set of CLIs through the shell PATH: safe help/refusal probes, reading the signed origin,
the suite check, an update dry-run and a negative control of a damaged artifact.

The result is one tgz, one `<archive>.manifest.json` and one
`stitchdevkit-X.Y.Z.manifest.json`. The suite manifest contains the shared 40-character source
SHA, the version, the exact file names, the SHA-256 of each tgz and package manifest, and the
canonical digest of the whole composition.
A missing package, version/tag drift, source-SHA drift or a checksum mismatch forbids the
release. The digest detects a desynchronization, but is not a digital signature itself.
GitHub-independent delivery uses the [`Internal release origin`](release-origin.md): a signed Ed25519
manifest binds the same suite, source snapshot and content-addressed objects to an explicit trusted
public key, and `bun run origin:publish` writes a packed suite into one. The origin uses no registry.

DevKit's own public release (`bun run release`, section "Publishing a release") ships a different
set: the signed public assets of [publication](publication.md) (`stitchdevkit-<version>.tgz`,
`install.sh`, `manifest.json`, `THIRD_PARTY_NOTICES.txt`, `SHA256SUMS`, `SHA256SUMS.sig`) in a GitHub
Release, and the same archive on npm. Package-specific tags and partial releases are not supported.

The DevKit library keeps the ordinary bare imports of its dependencies: each is declared, this
is checked at packing (JS and declarations) and recorded in `lib/package-imports.json`.
The sources write relative imports with the file extension (`./a.ts`); one `tsc` pass with
`rewriteRelativeImportExtensions` emits JS with `./a.js` and declarations with `./a.ts`, and
the build has no code of its own for rewriting specifiers. The tool's StitchKit is not an application
peer; the application chooses its own version independently and, when it imports StitchKit or another
package from the SDK's dependencies, declares it in its own installation boundary itself. The standalone
updater is built from source separately from the library outputs; the stable bin and all emitted
JS/native sidecars stay inside `lib/`. Production
pack, observation and runtime-generation qualification use one artifact builder;
a raw source pack does not replace the check of the package actually shipped.

The StitchKit bundle is one JS file: it does not put the Darwin native addon beside itself. The
standalone updater and the runtime builder connect it themselves through `stitchdevkit/darwin-native-packaging`
(`createNativePackaging`, companion delivery, `arm64` and `x64`): the digest-verified
StitchKit addons `darwin-arm64-<hash>.node` and `darwin-x64-<hash>.node` lie in the updater's
`entrypoints/` and in the runtime builder's `runtime-assets/` and are part of the inventory. Without them a
Darwin host reports the process backend as `unavailable`, not a dead owner. Linux does not load them.

`<hash>` is the first 16 hex characters of the addon's published SHA256 (StitchKit's `[hash]`). Programs
of one runtime root may be packed by different copies of StitchKit (the release runner by the
application's StitchKit, the launcher guardian by the SDK's StitchKit), and their addons differ in bytes.
Under one fixed name the second program would get `Runtime output collision refused`; different bytes
get different names, identical ones get one. The root's collision protection is not weakened: a file
whose bytes diverge from those recorded under its name still refuses.

The runtime builder packs a program with the plugin of the StitchKit that resolves from the directory of
its entrypoint (`darwinProgramNativePackaging`): a plugin intercepts only the loader of the StitchKit it
was created from, so a plugin of another copy would leave the program's loader unpacked in a
"successful" build. A generation restored from its lockfile thereby gets the plugin of
its own copy. A StitchKit with a packaging entrypoint that does not accept the companion-delivery options
(0.104.1) or does not substitute `[hash]` into the addon name (before 0.105.1: the name comes out as the
literal `darwin-arm64-[hash].node`, `darwin-native-packaging-unnamed`) refuses with the name
`runtime-program-native-packaging-unavailable` with the version before the first file is written; an
entrypoint that does not resolve StitchKit by name, and a StitchKit older than the packaging entrypoint (its
bundle has no native loader) are built with the DevKit plugin.

A program is compiled in one place (`bundleRuntimeProgram`): the build into the runtime root and the
digest of the runner that confirms hosted gate evidence read the same bytes, including Darwin
packaging. A separate build without the plugin gave a different runner as soon as it contained a StitchKit
loader, and the evidence never matched the file sent.

The operational release runner, the pre-deploy check and application programs use one provider:
the StitchKit resolved from the entrypoint of the program being built. The same resolver directs all bare
`stitchkit` / `stitchkit/*` imports to that installation, including the imports of the SDK and of modules
from another checkout. The installed SDK tools keep their own exact pin; the package manager graph and the
check of signed bytes are not rewritten. A missing export of the selected version is
`program-stitchkit-import-unavailable` with the specifier and the program boundary, without a fallback to
the SDK. Explicit paths to the loader of another physical installation are not rewritten and get the
standard native packaging refusal. `doctor` uses the same resolver and names such foreign paths separately.
The application's StitchKit + the native-free `stitchdevkit/runtime` remains an independent supported graph.
Entrypoints that bundle `stitchdevkit/release` require StitchKit `>=0.140.0 <1` (plus the published Wire client's StitchKit peer range). The release runner uses its provider's contract effects.

The runtime builder keeps one `entry/file/digest` row for identical Bun outputs of one
entrypoint. Different versions of an installed dependency may produce identical native assets;
a matching path and SHA256 allow a physically shared file, but not a repeated inventory row.
One file of two different entrypoints keeps a separate attribution to each entrypoint.
A byte conflict, a repeat in an already written inventory, a symlink of a directory or a file are
forbidden. Raw output row/byte budgets are checked before canonicalization and are not extended by
duplicates. The sealed observation artifact and the launcher check the whole inventory and the sidecar
digests before importing the owner or executing the runner; the consumer does not edit the inventory after
the build.

## Discipline of a prepared release

A release is one commit that carries the tag, and honest messages before it. The rules check
a prepared release and never rewrite history; a refusal names the rule and the way to
fix it.

**The rules are asked once — by the `tag` stage.** `releaseDisciplineRefusal` (`scripts/release-discipline.ts`)
judges commits, so it is asked once the release commit exists: the `tag` stage of `bun run release` asks it
after both proofs and before it makes a new tag. A refusal stops the release there, with the branch moved
on this machine and nothing pushed or published. The commits between the previous `v*` tag (reachable
from HEAD) and HEAD are checked, without merge commits:

- `commit-subject-format`: subject `<type>(<scope>): <result>`, type is feat/fix/test/docs/
  chore/refactor/perf/build/ci;
- `commit-scope-required`: `feat` and `fix` require a scope;
- `commit-subject-vague`: the verb improve/update/cleanup/harden/refine/tweak/polish/enhance/adjust
  requires an object of at least two words; the check is cheap and catches a bare verb, not meaning;
- `commit-body-required`: a commit that changes files in more than one `packages/<name>/` has a body;
- `commit-no-attribution`: neither a trailer `Co-Authored-By`/`Assisted-by`/`Generated-by`/`<agent>-session`,
  nor a "Generated with" line;
- `release-commit-is-the-bump`: the `tag` stage puts the tag on HEAD, so HEAD must be the commit
  that changes `version` in `package.json`. The stage creates the tag; the check only makes sure it
  will land on the bump.

A refusal fails the `tag` stage with the text `release-commit-discipline: …` and the rule names. These
rules are not part of `bun run gates`: gates run on a tree whose commits do not exist yet, while the rule
judges the commits after the last tag. The same question is asked of the committed history by
`bun scripts/release-discipline.ts` without starting a release; the message of a candidate that is not
committed yet is judged only at `tag`.

**In `bun run release:readiness`** (part of the gates; the version from `package.json` is checked, history
is not touched):

- `changelog-one-list`: a version's entry in the three `CHANGELOG.md` files is one continuous list; an
  empty line between items is refused;
- `bump-regenerates-lockfile`: the versions of the workspace packages in `bun.lock` equal the manifest
  versions. `bun install --frozen-lockfile` does not notice a lagging version, so `install:idempotent` does
  not cover this half of the bump.

There are no other derived files with the version in the repository: `observation-capability.json` is
removed, `bun.lock` is the only one. Checking the CHANGELOG line "all dependencies updated" against the
`bun.lock` diff is not automated: a lockfile diff does not distinguish "all updated" from "what changed in
the manifests was updated", so the check would be either empty or false.

## The native gate lane

`bun run gates` starts the root controller on Linux with systemd and PM2. Ordinary stages
run as the declared `gateUser` (or the unprivileged `SUDO_USER` in CI).
The mandatory stages `test:native` and `test:runtime-generations` keep root. Both check
PM2 resource closure in isolated child cgroups inside the same run envelope; the installed
lane repeats real PM2/Chromium/SQLite scenarios on the emitted SDK. `test:native` runs the managed
recipe: explain, check, bundle, adopt, first-host, deploy, a repeated deploy without a restart,
a new release, verify, rollback and status. It sets `DEVKIT_REQUIRE_NATIVE=1` itself.
Both lanes also set `DEVKIT_NATIVE_LANE=1` for their tests. The native fixture
(`nativeScopeCommand`, `test/fixtures/linux-cgroup.ts`) without it refuses before starting PM2, a browser
or a database: `native-fixture-outside-native-lane`. A bare `bun test` of a native file from a login shell
enters neither an admitted run nor its envelope. That is how, once, four browser cases of one file
in 90 s took the free memory of a shared node from 8.3 to 1.2 GiB, and the kernel answered with a global OOM.
One native file is run in a bounded way as `bun run test:native <file>`: files from the command
line replace the lane's list and run in the same admitted run. The fixture itself cannot read the node's
envelope, because the test reads its own node root, not the machine's; so the runner tells it about the
lane.
`needs.root()` and `needs.systemd()` (`test/fixtures/native-required.ts`) read the same mark: on a host
that has root and systemd, a test outside a native lane still lacks the lane and is skipped, so a wide
`bun test` from a root shell neither starts native fixtures unbounded nor meets their refusal halfway.
Such a test is therefore executed only by a lane that lists its file, and
`test/a-native-test-runs-in-a-native-lane.test.ts` holds every test file that asks for root or systemd
(itself or through a test module it imports) or starts the native fixture to the native or installed
lane's list, and every listed name to a file that exists. A file nobody lists runs nowhere: one was red
under root from 0.293.1 to 0.309.3 while every gate stayed green.
The absence of Linux, root, systemd or PM2 is a named refusal before packing. CI explicitly
installs PM2 and passes one PATH to the controller and the unprivileged stages.
The native stage uses the same run envelope and scratch ceiling with a watchdog and a stop.
It also checks a real root snapshot of another Unix user's checkout through the
gate account's HOME, the preservation of bytes/index/modes, the handoff to gateUser and the refusal of a
neighbouring checkout.

Other tests with special requirements use `testRequiring` and
`test/fixtures/native-required.ts`: on an unsuitable host they are skipped, and with
`DEVKIT_REQUIRE_NATIVE=1` a missing requirement becomes an error. The check
`test/a-test-is-skipped-only-for-what-the-host-lacks.test.ts` refuses any other
way of leaving a test unrun. A refusal for a user without root is also checked
under root through uid 65534 (`test/fixtures/as-unprivileged.ts`).

Native fault controls prove their premise: the writer answers over HTTP after the refusal,
and the existence of `/proc/<pid>` alone does not distinguish a live process from a zombie. Before the
outcome assertions, cleanup already owns the PID and the native epoch. Before the final stop/delete
the fault settings are reset: cleanup must not spawn a new child of a still live
predecessor or of a wrongly admitted candidate. Injecting a refusal before the stop and after capturing
the epoch checks both cleanup branches; the shared guard does not change in the process.

Every test that needs root or systemd is in a lane, so the native lane is the whole native suite:
`bun run test:native` runs it, and `bun run test:native <file>` one file of it. Skips of other
host-specific tests (Linux, a command on PATH) stay visible in the suite report.

## Cost of the gates

`bun run gates` is `scripts/gates.ts`: the stages (`GATE_STAGES`) run in waves. The stages of one wave start
together and write their output line by line with the stage name (`[lint] …`); a stage that runs alone writes
to the terminal itself. The next wave starts when the previous one has finished. A wave with a failed stage is
run to its end, so that the report names all its refusals, and the run stops there; the exit code is the code
of the first failed stage in declaration order.

| Wave | Stages | Why exactly so |
|---|---|---|
| 0 | `install:idempotent` | Asks whether installation changes a tracked file; while it runs, nobody writes into the tree. |
| 1 | `quality:policy`, `docs:check`, `release:readiness`, `prepare:sdk`, `check`, `lint` | They need nothing from each other. Fast type and style refusals arrive before five minutes of the suite. `prepare:sdk` packs the SDK once. |
| 2 | `test` | Needs the archive from `prepare:sdk`. The cores and memory of the run belong to it alone (see below why not together with the lanes). |
| 3 | `test:conformance`, `test:runtime-generations`, `test:native` | Each lane owns its scratch. The native and installed lanes share one number of workers inside the shared run envelope (see "Workers"). |
| 4 | `verify:sdk` | Proves that the archive still describes the tree it was packed from. |

A new root test helper goes both into `SHARED_TEST_SUPPORT_FILES` of the installed lane and into the
`SHARED_MODULES` registry of the uniqueness check. Before a release,
`test/a-test-support-module-exists-once.test.ts` is run: the presence of a copied file without
a check of the shared registry does not confirm that the test support is complete.

**One SDK archive per run.** `prepare:sdk` packs the SDK from the author's tree into the run's scratch and
writes a descriptor (`DEVKIT_TEST_PREPARED_SDK`). Stages that need the archive copy its bytes; each copy
is checked against the digest of the archive and the manifest. The question "did the tree change while the
stages ran" is asked once, after the last stage that uses the archive: `verify:sdk` checks the source digest,
the archive bytes and that what the archive names and pins is what the workspace manifest declares. A run in
which the tree changed is rejected whole, rather than passing on an archive of old code. The separate stage
`test` (`bun run test`) prepares and checks the archive itself.

After the run a table `stage — seconds — code — scope memory peak` and the wall are printed; the stages of one
wave overlap, so the wall is smaller than the sum of the rows. The peak is taken from `memory.peak` of the
run scope the gates run in (only a run under an envelope with placement opens such a
scope; outside it the column says `not measured here`). `memory.peak` is cumulative and is not reset between
stages, so it names the wave at which the peak was first reached, not the consumption of each stage. The
`test` stage prints `suite timing:` — the sum of file times from JUnit, the wall, the effective parallelism and
the longest files.

Below the table there is a line per wave (`scripts/gate-wave-usage.ts`): its wall, the run scope's CPU over
the wave (`cpu.stat` `usage_usec`) as the average number of busy cores out of those the envelope allows, and
the peak of anonymous memory (`memory.stat` `anon`, sampled once a second). This line decides the schedule:
whether the wave has cores and memory for more workers. Outside a run scope both numbers are
`not measured here`, not zero.

**Workers.** The `test` stage takes 85 % of the cores the node allows the run (`cpuPercent` of the envelope):
10 of 12. Each worker starts its tests' child processes (the compiler, installations, release runners) on the
same cores, so workers "for every core" only line these processes up one after another and bring their own
memory. The operator sets the number for one command through `DEVKIT_TEST_WORKERS`; for the lanes this number
only lowers their share.

The wave 3 lanes wait for what they start (PM2, systemd, Next, Chromium), so they get `LANE_WORKERS_PER_CORE`
(4/3) workers per envelope core: 16 on 12 cores. The native lane gets 3/8 of them by its share of file time
(6), the installed lane the rest (10). Outside an envelope the lanes share `DEFAULT_TEST_WORKERS` (3 and 5). A
lane ends with its longest file, so long native runs are split into files: maintenance into six
parts (`MAINTENANCE_PM2_PARTS`), the managed deployment recipe into the recipe and a release of two
environments.

The order of the files is set by recorded durations
(`test/test-timings.json`): Bun starts with the longest, and the `test:runtime-generations` lane gets the same
durations under its own paths (`laneTimings`), otherwise its longest files would run last.

The rules of the worker count and the stage order:

- **The node is busy with the processor, not with slots.** There are as many workers as the cores the envelope
  allows (85 %); more slots bring memory without a gain in time, and all workers stay busy at ten.
- **The limit is the slice's memory.** The envelope's `memoryMb` is smaller than what the slice has available,
  so that the limit is reached inside the run's scope and kills it alone, not the slice's, where a foreign
  process could become the victim. The limit can be raised only at the slice (`fleet host-resources`); that is
  the fleet's decision.
- **The lanes after the suite, not beside it.** Running at the same time as the suite they share the same cores
  and the same memory and do not shorten the wall, but raise the memory peak.
- **Coverage costs almost nothing**, so it always runs. File isolation (`--isolate`) costs about a tenth
  of the time and stays: without it a test depends on the state of a neighbouring file of the same worker.
- **The gate proves the candidate before it is committed, beside the clean runner.** A receipt of a whole
  gate already run on the same tree is reused, so a gate the operator ran is not run again by the release
  (section "Publishing a release").

## Publishing a release

DevKit publishes itself with `bun run release <version> [--message <file>] [--work-items <file>]`
(`scripts/release.ts`). The stages are those of the library publication primitive
(`stitchdevkit/release/library`, [release-library.md](release-library.md)) run from DevKit's declaration,
`scripts/release/devkit.ts`; DevKit's own stages (`assemble`, `node-update`) and its signing are in
`scripts/release/publication-stages.ts`. The work items (a JSON list of
`ReleaseWorkItemReference`) travel in the publication's release intent, sealed with the message as its
purpose, so a consumer's `requires: work-item` resolves from the publication journal and not from a letter;
a list that is missing or not of that shape refuses the release before any stage. A candidate commit is proved twice at once, committed, tagged and pushed;
its signed assets become a draft GitHub Release; npm publishes the same signed archive; both are checked
from the outside; the release is made public; and this node updates to it. Each stage is also a command
of its own, `bun scripts/release/stage.ts <stage> <version>`, and passes over what an earlier run already
did, so a release that stopped is run again from the top.

A machine that publishes DevKit declares `/etc/stitchdevkit/release-publisher.json`
(`release-publisher/v1`: `gateUser`, the account the ordinary gate stages run as, and `signingKey`, the
absolute path of the Ed25519 private key PEM). Without it the release refuses before any stage with
`release-publisher-profile-missing` (`scripts/release/publisher.ts`).

### What each stage closes

`library/` is `packages/sdk/release/src/library/`.

| Stage | Threat it closes | Where |
|---|---|---|
| preflight | releasing a version the tree does not claim; a machine that does not publish DevKit | `scripts/release.ts` |
| `candidate` | proving one tree and committing another; a red found after the commit | `library/candidate.ts`, `library/tree-stages.ts` |
| `ci` | a release that only works on the node that built it | `library/proofs.ts`: dispatches `.github/workflows/ci.yml` (the `workflow-run` proof) |
| `gates` | unverified code in the release | `library/proofs.ts`: `bun run gates`, or its fresh receipt (the `node-receipt` proof) |
| `evidence` | tagging before the clean runner said green | `library/proofs.ts` |
| `commit` | a release commit that is not the proved tree | `library/candidate.ts` (`adoptCandidate`) |
| `tag` | a tag on unproved bytes, a moved published tag, a history with bad subjects | `library/tree-stages.ts`, `scripts/release-discipline.ts` |
| `push` | a release that exists on one disk | `library/tree-stages.ts` |
| `assemble` | two signatures over two builds of one tag | `scripts/release/publication-stages.ts` |
| `github-release` | a half-uploaded release; a public release rewritten | `library/forge-stages.ts` |
| `npm` | npm serving an archive other than the signed one | `library/npm-stage.ts`, `npm-publish.ts` |
| `verify` | a release nobody checked the way a consumer gets it | `library/forge-stages.ts`, the pinned key in `scripts/release/publication-stages.ts` |
| `publish-release` | a rollout before npm serves the same bytes | `library/forge-stages.ts` |
| `node-update` | the publishing node left on the previous version | `scripts/release/publication-stages.ts`, `scripts/release/node-hold.ts`; optional, a failure is reported and the release stands; a hold on the node is said before the first stage |
| `status` | the final summary | `scripts/status.ts` |

### The candidate is proved before it is committed

The gates take almost all of a release, and a red found there must not cost a commit. The candidate is
the working tree as Git would commit it with everything added, computed in a copy of the index so the
operator's index is never touched, and made into a commit object whose parent is HEAD with the message
from `--message`. It is pinned at `refs/devkit/prepared-candidate` and pushed as the branch
`release-candidate/<version>-<sha12>`; HEAD, the branch and the index do not move.

`commit` moves the branch to that same commit by compare-and-swap from HEAD and sets the index to its
tree. It is refused with `release-candidate-moved` unless the candidate is still exactly the working
tree on top of HEAD: an edit after the proofs means proving again. A release run again on the same
tree keeps the candidate it already made, so the proofs it has still count. On a clean tree the
candidate is HEAD itself. After `push` the candidate branches of the version are deleted: they were
proposals, and the tag is the answer.

### Two proofs at the same time

A tag needs both, and `tag` asks for both itself:

- **The node's gate**, `bun run gates`, proves the exact tree with the checks that cannot leave the
  node (the native lanes, the installed lane, coverage floors). The gate decides what the tree owes,
  every test for a minor version and the tests the change can reach for a patch, and a green run
  leaves a freshness receipt under that mode, bound to file content, so a gate already run on this
  tree is not run again. The release accepts either mode; `devkit-quality gate-status` asks for a
  whole gate.
- **The clean runner**, `.github/workflows/ci.yml` dispatched on the candidate branch, runs
  `bun run check`, `bun run lint` and `bun run release:smoke`. It proves what the node cannot: a
  checkout with nothing else on the disk, and the packed archive as a consumer installs it.

`ci` starts the clean runner and does not wait; `gates` runs meanwhile; `evidence` then waits for the
clean runner. The full gate stays on the node, so the clean runner is never the slower half, and asking
for both costs no time over the gate. A green or running clean-runner run of the same commit is kept; a
red one is started again, because a release run again is the operator saying the cause is gone.

### Draft, npm, verification, then public

`assemble` builds and signs the public assets once per tag (`publication-guard.ts --assemble --sign
<key>`, then `--verify`), from the release commit; a tree changed since refuses. When the forge already
holds a complete signed set for the tag, that set is taken back instead of rebuilt, because a second
build is a second signature over bytes nobody proved equal.

`github-release` creates the GitHub Release as a draft with those assets and the version's changelog
notes. A draft holding other bytes is an upload that stopped half way and is replaced whole; a public
release that differs is never touched (`release-assets-diverged`).

`npm` dispatches `.github/workflows/npm-publish.yml` on the tag's own ref, so the provenance names
`refs/tags/v<version>`. Its `release` job downloads the draft's assets; its `publish` job checks them with
`bun run publication:guard-release` and runs `bun scripts/release/npm-publish.ts`, which publishes that
signed archive through `publishTrustedNpmPackages`. npm therefore serves the bytes the release signed:
`npm view stitchdevkit@<version> dist.integrity` is the integrity of the release's
`stitchdevkit-<version>.tgz`.

`verify` downloads the release from GitHub and checks it under the pinned key, then checks with
`verifyTrustedNpmPackages` that npm serves that archive with provenance from the tag and its commit.
Only then does `publish-release` make the draft the public, latest release. Nodes update from the latest
public GitHub Release, so making it public is a rollout, and it must not begin before npm serves the
same bytes. A release that stopped between npm and the public release is what `bun run status` names as
a `channel` line in `bad`: the latest GitHub Release and npm `latest` differ.

### Records of a run

`bun run release` writes the run transition by transition to the node's publication journal through
`conductPublication` (`stitchdevkit/release/publication`), the conductor a consumer's publication uses
([release-observation.md](release-observation.md)). A failed transition carries the stage's command and
exit code; the cause is the stage's own output above it. A transition the journal refuses is counted
(`journalFailures`) and said, and does not stop the release.

### The consumer updater reads only a signed origin

`fetchSuite` (`consumer-update/fetch.ts`) copies a suite from a signed origin and nowhere else, and
`resolveUpdateTarget` (`consumer-update/update-target.ts`) refuses a machine with no usable origin
profile and no `--origin` with `origin-unavailable`, before anything is fetched. The updater once read
a suite from a GitHub Release as well, but the public release holds the signed npm archive and its
checksums, never the three-file suite (`verifyPublicReleaseDirectory` refuses a `.manifest.json`
sidecar there), so that path could only fail after the download. A project that installs DevKit from
npm updates it with its package manager. The refusals are pinned by
`packages/sdk/test/update-target.test.ts` and `packages/sdk/test/consumer-update-command.test.ts`.

Nodes do not take this path: `devkit update` reads the signed public assets of the latest GitHub
Release ([node-update.md](node-update.md)).

### How release time is measured

Release time is the sum of the stages' durations in the final JSON of `bun run release` (`durations`,
milliseconds per stage). Measuring the next release:

```bash
bun run release <version> 2>&1 | tee release-<version>.log
awk '/^\{$/{buf=""} {buf=buf $0 "\n"} /^\}$/{last=buf} END{printf "%s", last}' release-<version>.log | jq '[.durations[]] | add'
```

The release has no time budget of its own; the gates keep theirs (`GATE_BUDGET_SECONDS`).
