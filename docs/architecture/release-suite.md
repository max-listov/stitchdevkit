---
title: Release suite
description: The format of the single lockstep wave of StitchDevKit and the fail-closed rules for building it.
type: architecture
status: active
created: 2026-08-09
updated: 2026-11-27 17:37 +08:00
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
release. The digest detects a desynchronization, but is not a digital signature itself. The GitHub
Release uses repository permissions as the mirror trust boundary. GitHub-independent delivery
uses the [`Internal release origin`](release-origin.md): a signed Ed25519 manifest binds the same
suite, source snapshot and content-addressed objects to an explicit trusted public key. A registry is
not used.

CI runs the root gates on push/PR as a witness. The canonical owner transaction works independently of
Actions; the optional mirror publishes one GitHub Release with the three files of the current suite.
Package-specific tags and partial releases are not supported.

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
Entrypoints that bundle `stitchdevkit/release` use the published Wire client's StitchKit peer
range `>=0.127.0 <1`. The release runner uses its provider's contract effects.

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

**The rules are asked once — by the transaction.** `releaseDisciplineRefusal` (`scripts/release-discipline.ts`)
is called from the `release:publish` preflight (`scripts/release-transaction/candidate-preflight.ts`, after
the check of the version and of the sealed candidate matching HEAD), before the workspace is created and
before the first install or gate. Every release goes through the transaction, so `bun run release <version>`
does not ask the rules separately: its first stage `seal` starts even on a release with a bad commit, and the
transaction stops it. The commits between the previous `v*` tag (reachable from HEAD) and HEAD are checked,
without merge commits:

- `commit-subject-format`: subject `<type>(<scope>): <result>`, type is feat/fix/test/docs/
  chore/refactor/perf/build/ci;
- `commit-scope-required`: `feat` and `fix` require a scope;
- `commit-subject-vague`: the verb improve/update/cleanup/harden/refine/tweak/polish/enhance/adjust
  requires an object of at least two words; the check is cheap and catches a bare verb, not meaning;
- `commit-body-required`: a commit that changes files in more than one `packages/<name>/` has a body;
- `commit-no-attribution`: neither a trailer `Co-Authored-By`/`Assisted-by`/`Generated-by`/`<agent>-session`,
  nor a "Generated with" line;
- `release-commit-is-the-bump`: the transaction puts the tag on HEAD, so HEAD must be the commit
  that changes `version` in `package.json`. The transaction creates the tag; the check only makes sure it
  will land on the bump.

A refusal is the outcome `failed` at the `candidate-sealed` boundary with the text
`release-commit-discipline: …` and the rule names. These rules are not part of `bun run gates`: gates run
on a tree whose commits do not exist yet, while the rule judges the commits after the last tag. The same
question is asked by `bun scripts/release-discipline.ts` without starting a release: that way a bad subject
is found before `seal`, not after it.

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
The absence of Linux, root, systemd or PM2 is a named refusal before packing. CI explicitly
installs PM2 and passes one PATH to the controller and the unprivileged stages.
The native stage uses the same run envelope and scratch ceiling with a watchdog and a stop.
It also checks a real root snapshot of another Unix user's checkout through the
transaction HOME, the preservation of bytes/index/modes, the handoff to gateUser and the refusal of a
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

The extended native suite can be run separately as root through
`DEVKIT_REQUIRE_NATIVE=1 bun run test`; the coverage runner keeps the operator's uid and
bounds the run with the same envelope mechanism. The full gate proves the mandatory
managed recipe; skips of other host-specific tests stay visible in the suite report.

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
`SHARED_MODULES` registry of the uniqueness check. Before seal,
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
run scope the gates run in (only the transaction and a local run under an envelope with placement open such a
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
lane ends with its longest file, so long native runs are split into files: maintenance into three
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
- **The gate does not stand on the hot path of a release.** It is run before the commit
  (`--gates-only --message`, section "A release in two steps"), and the release continues from `gates-passed`.

## Promotion transaction

Publication begins through `bun run release:publish` and a root-owned sealed profile. Fixed local
gates run through a root controller in a transaction-owned exact-SHA local clone with no shared object files;
ordinary stages use the unprivileged gate account; native and packed native qualification retain root
before a deterministic annotated-tag CAS. The owner
then signs and publishes immutable version bytes, advances a monotonic signed channel under an
exclusive fence, independently reads the origin and writes a signed durable receipt.

Crash resume verifies predecessor boundaries and never overwrites immutable tag/version/history
bytes. GitHub `.github/workflows/mirror.yml` is post-verdict: it carries the canonical receipt
digest, verifies the annotated remote tag and downloads the exact current three-asset set again. Its failure
leaves the signed internal release available.

The low-level `origin:publish` remains a compatibility/admin surface. The canonical release verdict is issued
only by the owner transaction; GitHub remains a mirror and a CI witness.

## Release steps: what each one closes and what is decided

A release is `bun run release <version>` (the stages `seal`, `publish`, `push-branch`, `push-tag`, `approve`,
`replicate`, `owner-install`, `mirror`, `status`), and `publish` is a transaction with nine recorded states.
The table names each step, the threat it closes and the decision. The decision is `keep` if the step is
checked by the release's consumers or it alone holds its boundary, `simplified` if what was superfluous was
its repetition.

| Step | Threat it closes | Decision |
|---|---|---|
| `bun run release` preflight: the version equals `package.json`, the tree is clean | releasing something other than what you see | keep |
| commit rules (`candidate-preflight`) | a history with bad subjects; not integrity | simplified: asked once, by the transaction |
| `seal` (`release-seal.ts`) | the candidate is chosen by a root file, not by the caller; identity for resume | keep; the previous profile is one `.bak` copy |
| headroom | a release on a node without memory or disk | keep |
| the installation policy (directories, keys, the gate account) | substitution of a directory or a symlink under root files | keep: the root/gate-user boundary |
| identity preflight, `loadSigner` | working without a key, a key that does not pair with the trusted one | keep |
| `assertCandidateFit`, stale profile | a profile of the wrong commit | keep |
| fence + loading the state with a check of the journal chain | two controllers; resume after a failure | keep |
| clone of the exact SHA under the gate account | gates on a dirty or foreign tree | keep |
| workspace check after the clone | a clone the check will not accept costs a clone, not the gates | keep: before foreign code runs the state has not changed yet, so the next check does not replace it |
| workspace check after the gates, before the signer | gate code substituted tracked bytes before pack | keep: the only protection of "what was packed is what was committed" |
| workspace check after the tag sync | the same as the check after the gates | simplified: the fetch carries one explicit ref and does not change what the check sees, so it would see the same state |
| `bun run gates`: the root controller and the unprivileged ordinary stages | unverified code in the release | keep |
| `release:smoke` | the packed suite does not install or does not run | keep |
| annotated tag (`git mktag`, CAS on the ref) | the tag points at other bytes | keep |
| pack, source archive, signed stage | substitution or corruption of the suite at the consumer | keep: the signature and the digest are checked by consumers |
| version publication | atomicity of the immutable version | keep |
| channel promote under the fence | a channel rollback, a race | keep: the statement is checked by consumers |
| independent read of the origin, materialize the suite | corruption of the written origin | keep: the same readers as the consumers' |
| signed receipt | attestation of the gates' digest, idempotent repeat | keep: the digest is part of the signed statement |
| reclaim scratch | growth of the state root | keep |
| `push-branch`, `push-tag` | durability of the release | keep |
| `release:replicate` | nodes without a fresh signed store | keep; the publisher's surface update runs beside the replicas |
| `release:owner-install` | the installed readers lag behind the suite | keep |
| `release:mirror` | a witness for consumers without an origin profile | keep: the GitHub path is reachable, see below |
| `status` | the final summary | keep |
| `release:rollback` (outside a release) | a channel rollback | keep: an emergency valve at no cost |

The order inside the transaction is set in `transaction-stages.ts` (`driveTransaction`) and pinned by behaviour
in `test/release-transaction-engine.test.ts`: the clone, the three gate commands, the workspace check, reading
the signing key, the tag, the exact workspace check before setting up the tag fetch, pack. A mutation of the
order turns exactly this test red.

### Automatic Git maintenance in the release workspace

The transaction's separate `gate-home` allows Git exactly two paths: the verified workspace
and its own `.git`. The root controller reads the first as the working tree, and Git's local
transport reads the second when creating the snapshot. A repeated preparation replaces this list;
host/user Git config does not change, other checkouts stay untrusted.
The fixed PATH of child commands includes `/usr/sbin` and `/sbin`: the root controller
uses the system `runuser` to hand ordinary stages to gateUser.

The one-off clone gets local `gc.auto=0`, `maintenance.auto=false`, `gc.autoDetach=false` before the first fetch. The tag fetch explicitly uses `--no-auto-maintenance`. A resumed workspace passes the exact-candidate/real `.git` verification before the clone-local policy is changed; the primary/global config does not change.

Before the ownership handoff there are no Git GC/maintenance locks; on Linux two process snapshots alternate with three lock checks, to see a fork during daemonization without `gc.pid`. The check distinguishes a Git subcommand from an ordinary argument with the text `gc`. The root release owner checks the processes of all users; an unprivileged fixture checks its own user's. A live or unverified lock, an active process and an unavailable measurement yield a refusal before the handoff: foreign locks are not deleted and processes are not terminated. The policy prevents automatic maintenance of the runner-owned clone, not an arbitrary manual `git gc --force`.

### The publisher's update beside the replicas

The update of the publisher's own surface (`node-surface-update`) reads the store the replicas copy from,
and writes nothing into it. It starts together with the replicas. The result: the replicas in the declared
order, then the publisher; a failed replica does not hinder the publisher's update, and a replica that
throws an exception raises it after the publisher's update has finished
(`scripts/release-replicate.ts`, `runReplication`). The gain is the publisher's update time, which is not
added to the replicas' time.

### Side records of a transition and their readers

At each of the nine transitions four records are written, at a completion without a verdict three more. A
record stays as long as it has a reader; there is no record without a reader.

| Record | Who reads it | Decision |
|---|---|---|
| `state.json` | loading the state on resume, reading the recorded state on a failure, `status` | keep |
| `journal/<revision>.json` | the chain check on every resume | keep |
| capture in the observation lane | `release:observation read`, `receipt-read`, `log-read` | keep |
| the publication projection into the operator journal | the readers of the observation journal (`readObservationJournal`) | keep |
| `controller-outcomes/<digest>.json` (on a completion without a verdict) | the observation lane's reconcile builds terminal events from them | keep |
| `failures/<time>-<uuid>.json` (on `failed`) | only the operator: the only place where the cause of the failure is recorded (observation records carry the stage and the outcome, not the text) | keep: there is no machine reader, but without it the cause is lost |
| the record in the node's publication registry | `node-publications-read` of the node's resident reader | keep |

The profile copy `.bak` is read by nothing and is kept as the only trace of the previous profile; it is one and
is replaced by every seal, so the directory does not grow.

### Why `release:mirror` stays

`fetchSuite` (`consumer-update/fetch.ts`) without an origin downloads the suite through `gh release download`
(provenance record `github-release`), and `resolveUpdateTarget` (`consumer-update/update-target.ts`) hands
the mirror to every machine that has no installed origin profile or has a damaged one, and to any machine with
an explicit `--github-fallback`. These branches are pinned by `packages/sdk/test/update-target.test.ts` and
`packages/sdk/test/consumer-update-command.test.ts`. As long as a consumer can end up on such a machine, the
mirror is the only source, and the `mirror` stage is the price of that source. The mirror can be removed only
after these branches are deleted.

### A release in two steps: the gates and the rest

The gates under the gate account take almost all of a release's time (the `publish` stage).
The transaction holds the `gates-passed` state, so they are passed separately and before the release commit:

```bash
bun run release <version> --gates-only --message <file> --work-items <file>   # candidate from the working tree, release work items as a note, seal, the root gate controller with ordinary stages under the gate account, stop at gates-passed
bun run release <version>                                 # adopt: the branch to the same commit; seal without changes, tag, origin, channel, replicate, owner-install, mirror, status
```

The order: the command → the commit → the release, where the commit is the `adopt` stage of the second run.

- **The candidate from the working tree** (`scripts/release-candidate.ts`). The tree git would commit
  after `git add --all` is computed in a copy of the index, so the operator's index does not change. From it
  a commit object is made with HEAD as its parent and the message from `--message`, pinned by the ref
  `refs/devkit/prepared-candidate`. HEAD, the branch and the working tree stay in place. The
  transaction's clone (`git clone --local`) gets this object together with the rest.
- **Admission.** Under `gates-only` the transaction accepts a candidate that is not equal to HEAD only if it
  is the pinned commit whose parent is HEAD. A profile left over from a previous release points at an
  ancestor of HEAD and does not meet this condition. The commit rules (`release-discipline`, including
  `release-commit-is-the-bump`) are checked on the candidate itself before the gates. So a wrong message
  or a version the commit does not change surfaces before the commit, not on the third release attempt.
- **The release.** `bun run release <version>` on a dirty tree continues only if the pinned
  candidate still equals the working tree on top of HEAD. The `adopt` stage moves the branch to it
  by compare-and-swap from HEAD and sets the index to its tree. What was released stops
  showing as both staged and unstaged, and the ref is removed. An edit after the gates yields the refusal
  `release-candidate-moved`, and the tree is gated again. On a clean tree `--gates-only` gates HEAD itself.

The second run continues from the tag and does not repeat the gates: verified by the engine test
(`test/release-transaction-engine.test.ts`, "a run asked to stop after the gates") and by the test
`test/a-release-is-gated-before-it-is-committed.test.ts`. The release time after the gates is the sum of
the other stages.

### How release time is measured

Release time is the sum of the stages' `durationMs` in the final JSON of `bun run release`. Measuring the
next release:

```bash
bun run release <version> 2>&1 | tee release-<version>.log
awk '/^\{$/{buf=""} {buf=buf $0 "\n"} /^\}$/{last=buf} END{printf "%s", last}' release-<version>.log | jq '[.stages[].durationMs] | add'
```

The seconds of the transaction are the differences of `recordedAt` of neighbouring records of
`release-transactions/<version>/journal/*.json`.
