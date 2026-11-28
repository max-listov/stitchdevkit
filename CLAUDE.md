# StitchDevKit — Project Rules

StitchDevKit is one Bun workspace supplying one publishable `stitchdevkit` package.
Release and Quality are internal modules exposed through that package's public subpaths.
One source commit produces one versioned release suite containing the DevKit archive,
its package manifest and the suite manifest.

Release core is consumer-agnostic. Generic package code must never contain consumer
names, process names, ports, URLs, absolute consumer paths, database assumptions, or
probe assumptions. Consumer identity and layout enter only through typed declarations
and `.devkit` receipts.

The package carries its own ordinary dependencies under its own installation boundary.
Application dependencies are independent. Consumers install the single packed artifact.
Declare dependencies in the package manifest and import them by their canonical names.
There are no vendored tgz files, vendored built artifacts or runtime aliases for former package
identities: a dependency that is not published is published first, then taken as an ordinary one.

Relative imports name the file as it is on disk, with its extension (`./a.ts`). Bun reads it,
and `emitLibrary` emits JavaScript with `./a.js` and rewrites relative `.ts` specifiers in
emitted `.d.ts` declarations to `./a.js`, so Node ESM finds the file and external consumers
typecheck under both `Bundler` and `NodeNext` with `skipLibCheck: false` without enabling
`allowImportingTsExtensions`. The package never imports itself by its own name: Release and
Quality modules import the core relatively, and a resource string that names an emitted file
(`Bun.resolveSync('./x.js', …)`) keeps `.js`.
`test/relative-imports-name-their-file.test.ts` refuses an extensionless, directory or
`.js`-for-`.ts` specifier anywhere in `packages`, `scripts` and `test`.

Import types at the top of the file with `import type`, not inline `import('module').Type`
or `typeof import('module').export` in signatures and aliases. Type-only imports add no
runtime dependency. Runtime `import()` needs a concrete conditional-loading or initialization
order constraint; ordinary module references use static imports. Generated vendor declarations
and fixtures whose subject is dynamic loading retain their original semantics.

## Potentially public

Treat this repository as if it were already public. It is private today, and the decision to publish
has not been made — but every line is written on the assumption that it may be read by someone who
is not us.

That means nothing written here names a consumer project, a machine, a fleet address, an agent
session, a private domain or a person. A consumer's pain enters as a reproducible technical case:
what broke, how to repeat it, what the API failed to offer.

There is no `responsible:` field. A document's authorship is its append-only `participants` journal,
and in this repository a row keeps only `role`, `harness`, `model` and `at`: the machine, the fleet
address, the session title and the person are fleet information, and in an open repository the work
is simply the work. A `responsible:` line with the identity filed off would still say an agent wrote
this and that somebody thought the fact worth recording, so that field is absent, not anonymised.

The boundary is held by `test/public-surface.test.ts`, which reads three scopes because they
answer three different questions. The working tree says whether a leak is about to be written and
is the cheapest place to catch one. The tracked set says whether one is already in history, which
is the answer that cannot be taken back and the one nobody was reading. The packed artifacts say
whether one actually ships. Source, tests, scripts and all retained documentation are inspected in
each.

The shapes it looks for are structural — a home path, a fleet-style node identity, routing
metadata, a credential in a URL — never a list of private names, because in an open repository
that list is itself the disclosure. What a repository writes on purpose is supplied as
conventions rather than compiled in, so the gate is adoptable elsewhere without inheriting this
repository's naming. An exemption is granted at the occurrence with its reason and is refused if
it ever excuses nothing: a whole-file allowance hides the next real finding in that file and
never notices when its reason expires. Internal backlog, requester identities and
operational evidence do not belong in this source checkout. Resolve their authorized private
working destination from the operator's external project context before writing; never create
a local internal queue or record a companion path here. Technical architecture and generic
decisions remain with the library. Installation, tests and builds require no private workspace.

Current-tree checks do not certify Git history or old release assets. Repository publication
requires separate history and asset review; relocating current documents is not history erasure.

## Gates

```bash
bun run gates
```

Ordinary gates never commit, push, tag, publish, deploy, mutate consumers, or mutate
the legacy source repositories.

When adding a branch to a long dispatcher, run
`bun test --isolate test/a-function-is-not-longer-than-three-hundred-lines.test.ts`
before the full gate. Separate dispatch from the request lifecycle when they reach the limit.

A gate run owes the tests its change can reach, and a minor version owes them all
(`scripts/gate-selection.ts`). The run compares the tree with the newest release tag HEAD
descends from, follows the imports of every test, and runs the tests that reach a changed file
beside the ones that always run: the tests under the root `test/`, which read the tree, and the
tests that reach the packed archive. The native and the installed lane run their own files among
those, and say so when they owe none. It prints the decision before the stages
(`→ gate selection: …`). The run is whole wherever a selection could not be trusted: a new minor
or major version, no release to compare with, a changed file no test imports or names (a
document nothing names is left to the documentation stages), a manifest or lockfile that changed
in more than its version, a source whose imports cannot be read, and any change to the gate
machinery itself (the scripts that run the stages and the fixtures they import), which stays
whole until the next release moves the tag past it. `DEVKIT_GATE_SELECTION=full bun run gates`
asks for the whole run. A selective run does not judge the coverage floors: a floor describes
the whole suite.

A green run has a budget (`GATE_BUDGET_SECONDS` in `scripts/gates.ts`): 300 s when it selects,
600 s when it is whole. A run that passes every stage and outlives it ends as
`gate-budget-exceeded`, with the table of its stages above the refusal. The numbers are what the
runs measured when the budget was written (265 s for a selective run of a patch to a widely
imported module, 475 s for a whole one, which took 694 to 765 s while its two lanes ran on two
workers each); they are lowered as the runs are shortened and
never raised to admit a slower one. A selective run that owes more than a third of the test files
is judged by the whole budget (`gateBudgetMode`): it runs only what it owes, and a patch to a module
most tests import (665 of 1017 files, 238 s of suite before its lanes) is not a five-minute run.

The gates prove a snapshot of the checkout taken when they start (`scripts/gate-snapshot.ts`): the
files the gate input digest counts (tracked and untracked, not ignored), a shared clone holding the
checkout's own index, and an install from the frozen lockfile. The stages run there, so the checkout
may be edited and staged while they run; the run ends by saying whether the working tree is still
the snapshot it proved. A tree that changed is gated again before it is released.

A green whole run writes the checkout's freshness receipt, and `devkit-quality gate-status`
answers from it whether the tree is still the one the last whole gate proved (`gate: fresh`, exit 0;
`gate: STALE` with the changed files, exit 1). The manifest is taken from the snapshot before the
stages, so an edit during the run reads as stale; a selective run and a release
(`DEVKIT_GATE_SKIP_FRESHNESS_RECEIPT=1`) write none. The receipt belongs to the checkout's owner
(`resolveGateFreshnessStore`): a gate started through `sudo` writes it into the owner's
`~/.local/state` and gives the owner what it creates, so the owner and root read the same file. A
receipt that cannot be written is said and leaves the run green; `devkit-verify --gate`
writes one only from a gate it executed, never from a reused attestation.

A gate run takes the node's one run place through the package (`withNodeRunPlace`), the same place a
project's own suite takes through `devkit-run`, so the two are counted together. A place
already held, or another run before it in the node's line, puts the run in that line: it says whom
it waits for and starts by itself on its turn, the higher priority of `run-priorities.json` first and
then the earlier arrival (`docs/architecture/shared-run-admission.md`). It waits two hours unless
`DEVKIT_GATE_WAIT_SECONDS=<seconds>` names another limit; `0` refuses at once. Nobody asks a
neighbour to pause by letter: the line is the coordination.

The run reads the Bun its stages start (the file behind `bun` on its PATH, and the version that
file answers) before the first stage and after the last (`scripts/gate-runtime.ts`). A file that is
not the one it started with ends the run as `gate-runtime-replaced`, naming both versions and when
the file changed, whatever the stages reported: an upgrade of the node's Bun under a run turns
tests red in words about runtime identity, a platform mismatch and a process that is not its own
executable, and none of them says the runtime moved.

Before it copies anything the run asks Biome whether the tree is formatted and its imports ordered
(`bun run lint:format`, under a second, no linter rules): a red is reported at once with the fix
(`bun run lint:fix`) and nothing is written, because a gate proves the tree it was given. The `lint`
stage still judges the rules, in the snapshot.

On a node whose release owner declares a gate account (`/etc/stitchdevkit/release-owner.json`,
`gateUser`), gates started as root hand their scratch to that account and run every stage as it
(`scripts/gate-account.ts`), as the release transaction does: a test that passes only as root fails
locally, not inside the release.

A release transaction runs the gates as the unprivileged gate account in its own copy of the
tree, so a failure there is reproduced by running the failing file the same way from the
checkout, which is why every tracked path must stay readable by other users (directories
`755`, files `644`, executables `755`):

```bash
sudo -u <gate-account> env -i PATH="$PATH" HOME="$(mktemp -d)" bun test --isolate --timeout 300000 <file>
```

The temporary `HOME` must be traversable by that account (`chmod 755`). The gate gives every
test 300 s (`TEST_TIMEOUT_MS` in `scripts/coverage-test-run.ts`), and Bun reads a test timeout
only from the command line, not from `bunfig.toml`; a bare `bun test` keeps Bun's 5 s, so tests
that run real processes (`tar`, `lsof`, stand-in signing tools) time out there on a loaded
machine without any assertion failing.

## Release order

Canonical publication happens only through the fixed root-owned `bun run release:publish`
transaction. The order is: exact clean commit → sealed owner profile → unprivileged gates →
deterministic annotated tag → signed internal-origin version/channel → independent materialization
→ durable `release-verified` receipt. GitHub CI, remote push and `.github/workflows/mirror.yml` are
optional post-verdict witnesses and never provide release authority.

The gates are the long part of a release, and they run once, before the release commit exists.
`bun run release <version> --gates-only --message <file> --work-items <file>` on the uncommitted tree makes the release
commit as an object on top of HEAD (HEAD, the branch and the index do not move), pins it at
`refs/devkit/prepared-candidate`, seals it and runs the gates under the gate account, ending at
the transaction's `gates-passed`. The packaged smoke starts beside the gates when the node holds
both at once and after them when it does not (`scripts/release-transaction/gate-run.ts`); the run
says which, and behind the gates it says how long they then have under each budget, because the
smoke's minute is spent from the release's time. `bun run release <version>` then moves the branch to that same
commit (stage `adopt`), seals it again (a no-op), resumes at the tag and runs every stage after the
gates. A release has a budget to its verdict (`RELEASE_BUDGET_SECONDS` in
`scripts/release-transaction/release-budget.ts`): 300 s when its gates select, 600 s when they are
whole, by the budget the gate run names in its last line. The clock starts when the transaction's
process has the node's place, before it pauses a stand or clones, and its gates must pass with 45 s of the budget left
for the stages after them, so a gate run green inside its own budget can still be too late for the
release. A release that reaches the end of its gates later stops at `gates-running` as
`release-budget-exceeded`, naming what each part took, and nothing is published; green gates whose
output names no budget stop it the same way (`release-budget-unnamed`). An edit after the gates refuses the release with `release-candidate-moved`: the tree is gated
again. On a clean tree `--gates-only` gates HEAD itself, without a message.

`--work-items <file>` after `--message` declares the version's work items and is required with it: a
JSON list of work item references (`[]` declares that the release carries none), validated and written as a git note on the candidate (`refs/notes/devkit/work-items`).
Both seals read the same note, so every transition of the run declares the same items; the note is
not pushed, because the items name a backlog this repository does not publish. Only a clean-tree release
without a message has work items `not-provided`.

A release stands in the node's line first, like every heavy run, and holds the place to its end; the
clock of its budget starts once it has the place, so time in line is not release time, and its gates
are told the place they run in and take no second one. Holding the place, a release never waits for
memory. Short of headroom for its gates, or for the smoke beside them, it pauses the stands the machine names —
`release-memory.json` beside the node profile, `{ "schema": "release-memory/v1", "pausePm2":
[{ "name", "reason" }] }` — reads the node once more and, still short, refuses at once with that
reading. Paused stands start again when its process ends, whatever the outcome; each pause and
return is a line of the release output. PM2 answering a start says nothing about the stand a second
later, so the record of a pause outlives the return: thirty seconds on, whoever reads the records next
(the status that ends the release, the next release) starts once more a stand PM2 gave up on, and
names one that fell again. A returned stand nobody has judged yet is said and is not green, and none
is started while another release holds stands paused. Each pause is written under the release state root before the
first stop, so stands a release paused and did not return are started by the next release and by `bun run status`. No file, nothing is paused. A machine that releases lists
every stand it may stop, and under `keepPm2` (same shape) every stand it keeps running through a
release; a release that pauses and `bun run status` both say where those lists and PM2 have parted,
and an entry PM2 does not hold is not green. A stand in both lists is refused when the file is read. The gates the transaction runs inside its scope do not measure again: a
second reading could only refuse, never free anything.

`run-envelope.json`, `release-memory.json` and `run-priorities.json` are machine-local configuration
under `/etc/stitchdevkit/` and are never stored in a DevKit repository. On the machine itself, the
installed `node-policy` command judges and writes them (`node-policy show`, `node-policy check`,
`node-policy write --file <file>` / `--from <dir>`, `node-policy set --memory-mb <n>`): the envelope
against the machine's published memory layout (`/var/lib/fleet/host-resources.json`, refused by name
when the machine has none), the list of stands against what PM2 holds, and priorities against their
schema. One refusal writes nothing, writes are atomic (mode 644), and replaced revisions are archived
locally under `<stateRoot>/node-policy-history/` (`docs/architecture/shared-run-admission.md`).

The local tag belongs to the canonical transaction; do not create or move it by hand. Mirror
reconciliation may push only the already verified exact tag object and the three receipt-bound
suite assets: the DevKit archive, its package manifest and the suite manifest.

A verified release is not finished until the branch and the tag are pushed. That is durability,
not authority — the verdict was reached and recorded before the push, and a forge that refuses
the push does not revoke it — but a release that exists on one machine is one disk away from not
existing at all, and eight tags once sat local while the channel said they were published. The
mirror switch governs asset reconciliation and release authority; it never governs whether the
work leaves this machine.

Run `bun run gates` after the last edit and before the push, including edits to workflows and
tests. A workflow is pinned by a contract test, so changing one without re-running gates buys a
red CI and another cycle.

External forge degradation affects only optional CI/mirror observation. Diagnose it from the
provider status and bounded mirror state; never delay, revoke or rewrite an already verified
internal-origin release because a hosted workflow did not start.

## Test-infrastructure rules

- `tsc -p tsconfig.json --noEmit` at the repository root checks `scripts/**` and `test/**` and
  NOTHING under `packages/**` — the root `include` says so, and each package typechecks itself
  through `bun run --workspaces`. So the root command is green on a package file with an
  undefined name in it, and using it to check a package edit is checking nothing while feeling
  checked. A package edit is verified by that package's own check
  (`bun run --cwd packages/<name> check`). Found by falsification: a deliberate type error and a
  call to a function that does not exist both left the root command at exit 0.
- The typecheck runs cold, because `incremental` made it lie. Every `tsconfig.json` here writes a
  build info under `.tsbuildinfo/`, and a cached one is not re-checked: five real type errors sat in
  `probes/*.ts` and `transports/launcher-observation.ts` through a green `bun run gates`, and
  surfaced only when an unrelated edit invalidated the cache. Those files last changed on 26 and 31
  August, so the cache had been carrying the verdict for more than two weeks. So `check` removes `.tsbuildinfo` first — the cache is for the editing loop,
  and the gate is the one place that must not be fooled by it. Measured: the whole root check costs
  seconds cold, which is not a reason to let a red typecheck report green.
- Raw, browser and fixture builds run outside a bun test worker as bounded Bun
  subprocesses. Rebuilding the engine modules the worker is executing has corrupted
  subsequent module reads under coverage (EISDIR on real workspace files).
  Shared fixture bundles are built privately and published by atomic rename
  (`packages/sdk/release/test/fixtures/loopback-host.ts` is the reference).
  Integration tests of public production builders retain their owning coverage;
  they do not rebuild the running test harness or replace its loaded modules.
- Test workers use only the current run's content-addressed Bun transpiler cache
  (`scripts/coverage-test-run.ts: isolatedTestEnvironment`). They never inherit a global
  cache or cache a verdict about a mutable source or dependency graph. Changed bytes,
  removed modules and independent installations must remain observable.
- A JSON body for a spawned process travels as a temporary file, never as a buffered
  stdin combined with a timeout kill (`transports/mirror.ts`).
- A failure that reproduces only in CI is diagnosed by reproducing the CI conditions
  locally first (CPU-limit the run, loop it), not by hypothesis-fixing through pushes.
- Bun's lcov counts a comment inside a function body against the basic block above
  it. A long comment placed after an uncovered branch lands in the denominator as
  uncovered, so adding twenty-four lines of explanation to `prepare.ts` once dropped
  a layer from 86.0% to 85.7% without touching a line of code. The fix is to hoist
  the comment into a doc comment on an extracted helper — never to lower the floor,
  which is what the next reader will reach for, because nothing about the symptom
  suggests the cause.
- A test never assigns to `process.env` or `Bun.env`. Workers share one process, so
  a global assignment is read by whichever test happens to run next; one such
  assignment produced a run that was red once and green the next time. What a test
  needs to vary is passed as an argument (`nodeRunEnvelope(profileFile)` is the
  reference).
- A test writes only where the run owns the lifetime, and a cache shared between processes is
  named after its content — never after a path, never after a timestamp. Both halves cost a
  release. A cache at a fixed `/tmp` path belongs to whoever created it first, so one written by
  a privileged run left the unprivileged gates failing with `EACCES` and the transaction refused
  at `gates-running`; which user goes first is luck, and the same shape sat unnoticed in a second
  fixture. A modification time is not the content either — `git checkout` writes an old file with
  a new timestamp, a copied tree writes new files with old ones — so a timestamp-keyed cache is
  one that is usually right, and when it is wrong it silently tests code that no longer exists.
  `packages/sdk/release/test/fixtures/source-digest.ts` is the reference: the run's own temporary root, the user in
  the directory name, the digest in the file name.
- A temporary directory in a test comes from `temporaryRoots()` (`test/fixtures/temp-root.ts`),
  the one helper every test package imports by relative path: tests are not shipped, so no
  production package depends on another through it, and a copy per package was four places
  to fix one hook. A file asks the helper for what its proof needs — a lifetime of the whole
  file (`lifetime: 'file'`), a base the proof names (`under('/tmp', …)`, because the release
  launcher runs only from `/tmp/release-*` and `/tmp/stitchdevkit-release-*`), work before a
  directory goes (`beforeRemoval`), a module that also runs under a plain `bun`
  (`outsideRunner: 'caller-owns'`). A fixture module that calls it owns what it hands out, so
  its callers register nothing and delete nothing. Package test scripts run `bun test
  --isolate`: without it a fixture module's hook binds to the first file that imports it and
  the rest leak. `test/temporary-roots-are-shared.test.ts` refuses a hand-kept list of
  directories under any name, a literal system path outside the named places, a second
  definition of the helper and any increase in raw `mkdtemp`. A root under a base the test
  names (`under`, `shortRoot`) is outside the run scratch, so nothing sweeps it when the run is
  killed before its hook: the helper records its process beside it
  (`/tmp/.devkit-test-roots-<uid>/`), and the first such root a later process asks for removes
  the roots whose process is gone (`sweepRootsOfDeadRuns`); the installed lane copies the
  package tests into a consumer, so `scripts/runtime-generation-lane.ts` ships its own copy of
  each shared test module (`SHARED_TEST_SUPPORT_FILES`) and rebinds the imports.
- What every test package needs of a test exists once, in `test/fixtures/`: the bounded runner
  of a process and the one reader of its pipes (`run-process`: `runProcess`, `collectProcess`,
  `streamText`), the gate that turns a skipped privileged test into a red one
  (`native-required`), the polling loop (`until`). A package copy of one is a second place to fix
  the same behaviour, and the two copies of the runner differed by an import before anyone
  noticed. `test/a-test-support-module-exists-once.test.ts` refuses a repeated module name, a
  child's pipe turned into text by hand, and a shared module that the tests the installed lane
  runs import but the lane does not carry.
- A test never sleeps for the time an effect usually takes: it waits for the fact (`until`, an
  event, `child.exited`), because a sleep that is long enough on a fast machine is the flake on
  a loaded one. A sleep that is the subject (a window in which nothing may happen, the bound of
  a race that turns a hang into a red test, a handler that must answer late) carries a
  `// sleeps:` comment saying what the time stands for;
  `test/a-test-waits-for-a-fact-not-a-clock.test.ts` reads the syntax tree and refuses a
  waiting call without one, and a comment that excuses nothing. A path that a run cannot take
  (it needs root, a systemd manager, Linux, a command on PATH) is declared with `testRequiring`,
  never with `skipIf`, so a gate that demands the native lane fails instead of passing by skipping;
  `test/a-test-is-skipped-only-for-what-the-host-lacks.test.ts` refuses every other way to leave a
  test unrun (`skipIf`, `runIf`, `if`, `skip`, `todo`, `only`, a test defined under a condition).
  A refusal only an account without root meets is not a lane of its own: the test runs it as one
  in every lane (`test/fixtures/as-unprivileged.ts`), because root reads past every file mode.
- Biome must not read `.gitignore` (`vcs.useIgnoreFile`). The plugin tests lint fixtures they
  create at `packages/*/.quality-fixture-*`, which is gitignored on purpose so a transient
  directory cannot enter a snapshot or a release-blocking dirty tree — and the same directory is
  linted on purpose, because a rule shipped by this package has to be judged by this package's
  config. Turning the ignore file into Biome's authority makes those two intents collide: the
  fixture stops being analysed, every plugin assertion reads zero diagnostics, and twenty-seven
  tests fail with `null` where a match array was expected rather than with anything naming the
  cause. Exclude build output with the force-ignore syntax (`!!`) instead, which is what it is
  for.
- A test that judges the content of the tree takes its file list from Git
  (`git ls-files --cached --others --exclude-standard`) and skips binaries by a NUL byte, not
  from a `readdir` walk: the gates run tests beside builds that leave ignored files in
  `packages/` for a moment (`.<n>.bun-build`, a compiled binary with ICU data in it), and a
  walk reads them. A zone-name scan once reddened a release that way, on a file no commit holds.
- Never assert a ratio between two live wall-clock measurements. State the absolute budget
  the assertion protects and compare against that: a warm-path gate once demanded that
  capture, restore and generate finish within 187ms because it was written as
  `warm <= ambient * 1.1`, and it reddened a full run at 2387ms against 2250 while proving
  nothing about the machinery it existed to bound. A gate that fails from someone else's
  load teaches re-running instead of reading.

## Editing files with a script

A scripted edit of a source file writes to a temporary path and renames it over the
target, and checks its anchor before it opens anything. It also carries the target's mode
across: a fresh temporary file is created 644, and renaming it over a declared `bin` drops
the executable bit — `bun install` then restores it on the next run, `install:idempotent`
sees a tracked file change during the install, and the gate refuses with a message about
mode 755 that says nothing about which edit removed it. `open(path, 'w')` truncates
at open, so a write that throws afterwards leaves zero bytes — `packages/release/src/index.ts`
was emptied exactly that way, and what made it recoverable was luck rather than the
tooling. This is why `sed -i` is banned, but the ban is on the mechanism and not on
the tool: a python heredoc that opens the target for writing has the same hole.

It also resolves the path before it writes, because a rename replaces a symlink with an
ordinary file rather than following it. The link is gone, the file it pointed at still holds
the old bytes, and the edit lives on in an orphan that the next thing to restore the link
deletes. Nothing about this is visible at the time: reading the path straight after the write
returns exactly what was written. A rule about how the work is done was lost that way within
the hour, and the only surviving copy of it was a session transcript.

## Closing a task

A task in the externally resolved working repository closes when its acceptance is proven,
not when the work has a plan for later. Filing a
follow-up records what remains; it does not close the line that remains. A whole conveyor once
reached `done/` with `[x]` on results nobody had produced, each one pointing at a fresh inbox task,
and the state of the project became unreadable from its own backlog — every claim needed the code
read to be believed, which is exactly what the record exists to save.

So: tick a line when a regression proves it. Leave it open, with a note saying where it went, when
it does not. A file with an evidence section and an unticked plan is honest; a file that ticks
everything and explains the gaps below it is not.

Ticking is half of closing. The other half is the move, in the same pass: `status: done`, the
`completed:` stamp, and a move into `done/`. Use `git mv` only with staging authority;
otherwise leave the filesystem move visible for review without changing the index.
Eleven remediation tasks once had every box closed,
an evidence section apiece and `status: inbox` — so the backlog called shipped work an idea, and
the only way to learn otherwise was to read the code. A task states its lifecycle twice, in the
field and in the directory, and two statements that can disagree eventually do. `bun run docs:check`
now refuses the disagreement in either direction: a closed file outside `done/`, a status that
contradicts its directory, an open box inside `done/`.

## Release readiness

`bun run release:readiness` runs inside the gates and refuses a suite whose shipping bytes
(`packages/`, templates included) moved past the version they claim. Publication itself is safe —
promotion refuses a tag that already resolves to a different commit — so the gate exists for
the moment of learning, not for safety: a whole release once reached `done/` at the previous
version, and only a person reading `package.json` noticed. The same gate asks the other half of
the bump: an unpublished version named by no changelog is refused, because the reason is written
while it is fresh, not reconstructed from a diff at release time.
