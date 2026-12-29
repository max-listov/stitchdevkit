---
title: Release engine
description: One-command exact-SHA state machine, immutable outputs and recovery boundaries.
type: architecture
status: active
created: 2026-08-09
updated: 2026-12-29 03:46 +04:00
---

# Release engine

Activation recovery is performed by a separate domain helper after the orchestrator checks that it
applies. It keeps the expected-current fence, the new activation ID, the selective
rollback processes and the ban on republishing a retained manifest under the candidate's contract.
Cleanup extracts a read-only inventory of owned children: it returns artifacts, targets and
reuse evidence. Selection, pins, locks, quarantine and deletion stay with cleanup orchestration;
the extractor gets no right to delete data.

The engine's evidence-only event projection, cursor replay and availability measurement are
documented in [release-observation.md](./release-observation.md).

Verification operations have one owning leaf contract (`engine/verification-operation.ts`): native
reports and operator results accept the same six IDs and integer nonnegative durations. The verifier
validates the complete report after public probes, before persistence and emission. A successful
deploy/auto lifecycle receipt embeds that final fresh `verificationReport` and validates its SHA,
activation log window, plan, process activation and timestamp against the receipt's fresh interval.

`readReleaseTerminalResult` and `deploy result` read an exact archived native attempt by SHA,
attempt UUID and invocation UUID. For deploy and auto, `receipt-bound` checks terminal identity,
completion times, candidate digest, plan, database mutations, process activation and fresh verification
against the lifecycle receipt and its frozen report. For verified manual rollback, `rollback-attempt`
reads the current verification and retained activation attempt ID from the archived operator attempt.
An archived failure returns `failed-attempt` with its original evidence. The read preserves the
original operator result and requires complete evidence for each association.
Deployment-owned desired runtime state and its verified atomic publication are documented in
[production-runtime-manifest.md](./production-runtime-manifest.md).
Symmetric execution nodes, workspace/serving separation, routing and bounded control-plane actions
are documented in [node-control-plane.md](./node-control-plane.md).

`stitchdevkit/release` is a generic engine. A consumer declares repository identity, components,
commands, outputs, processes, migrations, probes and recovery policy. The package contains no
consumer names, ports, hosts or business assumptions.

The repository is equally generic at release time: it never discovers or gates known consumers.
Package behavior is proven with neutral declarations and disposable fixtures; an installed
project proves its own adoption and runtime in its own repository. A production report can
motivate an identity-free regression, never a permanent cross-repository dependency.

## Public boundary

The single public project command entry is `runReleaseProjectCommand({ declaration, projectRoot, args })`,
exported by `stitchdevkit/release` (and invoked by `devkit release` when a project keeps only its
declaration). Its `deploy` subcommand is normally exposed as `bun run deploy`. It checks a clean canonical branch, reads active production SHA, creates one plan, safely pushes
exact HEAD, executes the selected transport and returns one typed terminal result. Which transport
a bare deploy takes is a project declaration — `transport: { default: 'actions' | 'direct' |
'local' }` — so a team that wants every release visible as one GitHub Actions run declares that
once instead of remembering a flag; any other transport stays one explicit flag away.

Lifecycle commands such as prepare, activate and verify are internal engine primitives. Operators
do not pass candidate digests or workflow IDs between commands.

### Ownership map

There is one lifecycle coordinator: `engine/release.ts`, and it reads as the list of its steps:
open the run, run the route of the command, classify a failure, finalize (cleanup and fresh
verification), conclude with the terminal attempt. The state machine itself lives in
`engine/run/`. One `ReleaseRunContext` carries everything a run knows, `routes.ts` holds one
function per command in a table keyed by the command enum (a command without a route is a test
failure), and a sequence that more than one route needs is written once: preparing, the database
stages, sealing a candidate, activating and verifying, publishing the runtime manifest. Stage
implementations live under `engine/stages/`; the cleanup stage is `engine/stages/cleanup.ts`
over one module per step of its report in `engine/stages/cleanup/`. Standalone current-release
verification lives in `engine/current-verification.ts`, and migration admission lives in
`engine/migration-safety.ts`. No stage owns or reconstructs the transition graph.

The host-apps installer follows the same shape: `host-apps/install.ts` keeps the public entry and
the installed command list and reads as the list of install stages, which live in
`host-apps-install/` (profile, generation binary, switch, per-platform units, published
documents, node plane, proof and receipt). Stages return what the next one needs; none keeps
state in a closure.

- `engine/schema-core.ts` owns shared command, stage and gate evidence; `options-schema.ts`,
  `evidence-schema.ts`, `outcome-schema.ts` and `cleanup-schema.ts` own their respective runtime
  objects. There is no schema barrel or second composition schema.
- `contract/project-schema.ts` owns declaration shape, `project-validation.ts` owns semantic and
  host validation, and the small `project.ts` module only composes their public contract.
- `adapters/systemd.ts`, `systemd-activation.ts`, `systemd-observation.ts`, `systemd-recovery.ts`,
  and `systemd-switch-*.ts` own systemd unit rendering, observation, activation, rollback, and
  automatic `devkit-switch` traffic-switch handoff; `adapters/static.ts` owns atomic static sites.
- `transports/transports.ts` chooses the operator mode, `portable-transport.ts` owns portable
  staging/execution, `snapshot.ts` owns isolated dirty capture, `snapshot-tree.ts` owns synthetic
  Git tree/ref mechanics, and `repository.ts` owns committed source identity and bundles.
- `stitchdevkit` consumer updates import their owning suite, artifact and accountability
  modules directly. The public package index is an API surface, never an internal dependency.

These boundaries are clean cutovers: removed god modules and barrels have no deprecated aliases
or compatibility re-exports.

This document owns the runtime trust contract. A change to lifecycle order, evidence schemas,
candidate semantics, activation, recovery or transports updates this reference in the same change;
the docs gate verifies its metadata and links, while review verifies semantic convergence.

**Validate a consumer declaration on entry, never behind the decision to use it.** Whether the
engine acts on a declaration — publishing a prepare cache, retaining a release, running a probe —
is policy and may be decided at any point. Whether the declaration matches reality is not: putting
that check behind an early `return` makes a configuration valid exactly when something happened to
consume it. Two defects of this shape reached production consumers. A misdeclared
`prepareCache.candidatePaths` was validated only when cold preparation ran longer than the
publication threshold, so the same commit passed at 4852ms and failed above 5000ms. Retention
metadata from an older suite was read only when a gate failed, so every green release hid it.
Neither is reachable on the paths this repository's own tests take, which is why both were found
by consumers rather than by us.

## State machine

One remote `auto` run performs:

```text
sync exact source
  → prepare candidate, execute gates, and run builds
  → host/database preflight
  → candidate seal and validation
  → migrate/initial seed
  → activate selected processes
  → runtime/public verify
  → schedule durable cleanup ∥ fresh independent verify
  → final receipt and persistent runner
  → locked maintenance GC outside terminal critical path
```

Every engine-owned host-tool subprocess uses one bounded executable path. It retains the directory
of the running Bun binary, then adds only supported host locations: `/usr/local/{sbin,bin}`,
`/usr/sbin`, `/usr/bin`, `/sbin` and `/bin` on Linux, plus `/opt/homebrew/bin` on macOS. Ambient and
command-specific `PATH` values cannot replace that list; other explicit environment additions,
including exact release identity, are preserved. A missing executable raises the typed
`CommandStartError` (from `stitchdevkit`) before a stage can mistake it for an ordinary non-zero command result.
Consumer-declared commands retain their existing environment and executable discovery; the
bounded policy applies only where DevKit itself selected the host tool.

The stage order above is the default, `database.ordering: 'build-before-migrate'`: the candidate
proves itself buildable before any production mutation. A project whose builds read the database —
a prerendering frontend cannot compile against a column that does not exist yet — declares
`database.ordering: 'migrate-before-build'` instead, and `auto`/`bootstrap` run
`prepare sources+artifact gates → migrate (→ seed/content) → database gates → build → preflight → candidate seal`. The exact pending
inventory and compatibility evidence choose `legacy`, `online` or `maintenance` for this release.
In strict mode every pending migration is checksum-bound as `online-compatible` or
`maintenance-required`; a pattern-clean SQL scan alone is unknown, not compatibility evidence.
The transition is sealed beside the component plan in candidate evidence and repeated in the
attempt and receipt. A build failing after an online migration activates nothing and follows the
declared DB recovery policy. A maintenance migration has already quiesced every declared
DB-dependent process, so failure keeps the verified maintenance surface active instead of running
old incompatible code. The rehearse/deploy split refuses mutation-before-build ordering: a
rehearsed candidate is built before any migration runs, which is exactly the sequence the
declaration rules out.

Component gates declaring `reads: ['database']` run against the prepared database, not during
artifact preparation. A gate declaring `reads: ['network']` reaches something outside its tree at
run time; a green run of such a source gate is never counted for another release of the tree. A source gate declaring `reads: ['version']` judges the number a release gives itself or its notes, so a green run from before they were written is not counted. `dependsOn` remains the complete dependency graph across phases. The
resolver validates that whole graph before projecting each phase; execution requires successful
same-candidate evidence for prerequisites outside the current phase. An artifact gate cannot
depend on an unexecuted database gate. Target gates may depend on verified source-gate evidence.
A failed prerequisite starts no dependent gate; a failed database gate activates nothing and, with
`migrate-before-build`, starts no build. A plan declaring no database impact still does not authorize
schema mutation: pending schema fails closed rather than becoming an implicit migration.
Attempt stage order and metadata `gateEvidence.databaseGates` record the execution boundary.

### Shared-node build resources

Candidate receipts keep preparation reuse (`candidateReused`) separate from complete seal reuse
(`candidateSealReused`). A retry can reuse a build yet measure dependencies and publish a fresh
seal; that is mixed work, not prepared activation. Only a validated retained seal earns the
prepared-activation SLO. Missing historical seal evidence is unknown, never inferred from a build
cache hit. Existing SLO limits remain unchanged.

**Admission bounds one command, not the stage around it — and that boundary is worth stating,
because the numbers it holds are not all its own.** A class declares `memoryMb` and `cpuPercent`
and holds a slot: that is a correct and complete description of a single build. The stage that
runs it also runs its own commands, in parallel waves, and those share the same cores outside any
slot or class. Measured on a live node with eight cores: one stage, twenty-four commands, two
hundred and sixty-four seconds of work inside a hundred-and-fourteen second stage; the same stage
on the same node measured 75.8, 343.7, 118.3, 129.4, 125.4 and 114.4 seconds across releases while
its sequential preamble stayed flat at twenty-one.

The consequence is precise. `memoryMb` is honoured exactly — it is a cgroup ceiling and the peak
is read from inside the scope. `cpuPercent` bounds this command's share and says nothing about the
stage's total demand. And `runSeconds`/`waitSeconds` are wall clock, which is the one quantity
admission does not control: a build holds its slot four times longer on a busy node without having
grown heavier. A build stopped by that budget therefore says so by name, and says that the number
it measures is shared, rather than presenting itself as a failed build.

**A stage's concurrency is declared by the node**, beside `memoryMb` and `cpuPercent`, and the
reason is the same one that put this policy beside the profile rather than inside it: node policy
does not belong in a file written for many nodes. A project knows its appetite for memory — 5122
MiB is a property of the work and travels with the code — but it cannot know how many cores it
will be given: the same build measured 6418 MiB on twelve cores and 5614 on eight. Asked to
declare its own concurrency, a project would name what its development machine allows, carry that
to an eight-core host, and reproduce the failure this repository spends its gates catching: a
number true in a sample where it could not have been contradicted.

Serialising a node's stages is `stageConcurrency: 1` — a setting rather than an architecture
chosen for everyone. Undeclared, waves are unbounded exactly as they were. The number is checkable
where it is written, because the node has `nproc` and its own service load, and a project has
neither.

**It narrows the spread by raising the floor.** Measured across six releases of one project: 75.8
seconds on a free machine, 343.7 on a busy one. Bounding the waves takes from the first exactly
what it gives the second, so a budget that is rarely exceeded today can end up approached by every
run instead of a few — worse rather than better. Choose the number by which worst case the node is
willing to have every time, not by how many fit, and check it the way the spread was found: set
it, run several releases and compare the maximum and the spread rather than the mean.

A node declares build resources in the setting `build-resources` ([node-settings.md](./node-settings.md)), never in its
profile, independently of application budgets and of what limits the library's own checks (`run-budget` and
`places`). Runs register in `queue-folder`, writable by the gate user, and their scope lives in the systemd
slice of `run-slice`. A user scope lands in
`user.slice`, which a host may cap for the people logged into it; a system placement keeps runs out
of it. Only root opens a system scope, so a gate started as root opens it around its unprivileged
stages, and a gate recognises the `devkit-run-*.scope` it was started in by its own cgroup
rather than opening a second one. `slicePercent` of `run-slice` (optional) names the one share of that slice's
memory and CPU all runs together may hold; the budget is checked against the limits the kernel reports
and the details live in `shared-run-admission.md`, "Slice share" and "The node policy beside the profile".

The placement is the contract, not a filing preference. The profile is parsed strictly by every
engine that reads it, and a consumer carries its own engine version, so a field added there is not
an optional feature to the versions that predate it — it is an unrecognised key that rejects the
whole profile. Declaring admission inside the profile therefore made the node unreadable to every
consumer that had not upgraded, which is the opposite of what a safety feature may cost, and it
was measured against a real installed engine rather than reasoned about. A separate file has no
such edge: an engine that does not know about build admission never opens it, so a node can turn
enforcement on while older consumers keep working unchanged. Any future node policy that older
engines must tolerate belongs beside the profile for the same reason.

The declaration sets aggregate `memoryMb`,
`cpuPercent`, `tasksMax`, reserved `servingMemoryMb`, bounded `waitSeconds`/`runSeconds`, and named
`classes` with per-command memory/CPU/task limits and `slots`. `defaultClass` explicitly selects
the class for commands without `buildResourceClass`; lightweight commands can declare a separate
class and proceed while the build class is occupied. Class reservations must fit the aggregate
capacity. Runtime declarations are never converted into build budgets.

A command may declare `buildResourceLimits: { memoryMb?, cpuPercent?, tasksMax? }`:
a non-empty strict object in which every value only narrows the corresponding ceiling
of the selected class. The minimums match the class: 32 MiB, a positive CPU percent,
8 tasks; memory/tasks are integers. Exceeding yields `build-resource-limit-exceeds-class`,
not a silent clamp. Missing fields are inherited. The class identity, slots, allowedCpus,
lock files, timeouts and the parent slice do not change; the host policy holds no command profiles.
Admission uses the effective memory: `min(memoryMb, admitMemoryMb ?? node.memoryMb)
+ servingMemoryMb`. This keeps the existing reserve/overcommit algorithm, does not promise
an unchanged amount of free memory under third-party writers and does not guarantee a stage's duration.

A command in the frame gets `GOMEMLIMIT` at 90 % of the class's `memoryMb`, unless the project set it
itself: a Go runtime (the TypeScript 7 compiler among them) does not read the scope's memory limit and
grows its heap until the kernel kills it. The local check (`release:check`) builds in the same frame when
the node has declared `build-resources` and the process can open it (root on Linux); otherwise it runs
under a local admission that bounds nothing and says so.

`buildResources: bounded` names the effective memory/CPU/tasks, threshold and unit;
admitted/finished/unmeasured/refused are bound by the same unit, and `ceilingMb` refers
to this command. With an unknown peak there is no invented zero. Different resource declarations
are not deduplicated as identical gates. The prepare cache binds the install/generate
declarations. Candidate metadata, prewarm and rehearsal bind commands with explicit
limits through `commandResourceDigest`; changing or removing limits requires a new
candidate. Without limits there is no additional digest; this is not a digest of the whole project.

Narrowable limits require engine 0.92.0 or newer. Old engines may drop an
unknown command field: that is not proof of enforcement. Running
old declarations on an old engine and new ones on a new engine side by side is safe thanks to the
existing locks and the unchanged policy. A production command with explicit limits outside an
enforcement context or without a node policy is rejected before the payload; internal bounded-system is
not a bypass.
`runLocalReleaseCheck` and the ordinary CLI `gate` execute local feedback with the shared
memory admission, without production cgroup enforcement, and explicitly write
`not-enforced / non-transferable-local-check`. When a command arrives and when a command
finishes, DevKit measures `min(host MemAvailable, effective cgroup headroom)` over
its own cgroup and all its parents. The residual accounts for actual consumption and
reclaimable inactive file cache; the memory of the current local check is not added back.
The declared `buildResourceLimits.memoryMb` are reserved in sum across the running commands.
A command starts as soon as its declaration fits beside them: the room for it is
the smaller of two numbers — the measurement on an empty machine minus the declarations of the running
ones, and the current measurement. One measurement does not do: it no longer sees the memory the running
ones have taken, and still sees the memory they declared and have not taken. All waiting commands are
checked, not only the oldest: one that fits starts, one that does not fit waits. The oldest of the
waiting is owed the memory being freed: it can be bypassed in the measurement that
found it waiting and in no later one, so its wait is bounded by the commands already
running. A refusal for lack of memory is issued only on a fresh measurement,
when nothing is running. Admission in batches waited for the longest command of the batch and took the
queue only from the head: on one consumer sixteen source gates took 82 s with the longest one
at 35 s. The graph, prerequisites, deduplication and the full set of gates do not change.
A command without a known memory budget runs alone with `exclusive-unbudgeted`.
This is serialization, not a memory ceiling guarantee.
A command whose budget does not fit the machine's free memory even with nothing running starts alone
too (`alone-short-of-memory`): a command that declares nothing starts in exactly that state, so a
declaration must not turn a passing release red. It is refused only by a bound no order of the commands
moves: a cgroup limit whose headroom it exceeds, all the memory the machine has, a node run place it does
not fit, or a machine with no memory free at all. A class-only declaration requires an owning node policy; an unavailable measurement
or a refused budget yield `LocalBuildMemoryRefusedError` with the code
`local-build-memory-refused`, a cause and the measured boundary before the payload.

Each gate says what it spent, split where the reader needs it split
(`packages/sdk/release/src/plan/gate-measurements.ts`): `queuedMs` from its turn in the wave to its
command's start, `runMs` from that start to its end, the `admission` it was let start with, and
`peakRssBytes`, the highest resident memory of its process tree that a reading found. One reading of
the process table, once a second, serves every running gate. A gate shorter than the first reading has
no peak (`null`), never zero. `gate.finished` in the progress stream carries all four, its
`durationMs` stays the sum of the wait and the work, and the source-gates timing of the release
result keeps them as `gates[]`, which the summary prints as one line for the gates together
(`gates 32 ran 284.7s and queued 230.1s in all · exclusive-unbudgeted ×32`) and one line per gate
with its work, its wait, its peak and its admission. A consumer's gates that ran one after another
used to read as 285 s of checks with 62 s for a 0.3 s command; the line now names the cause, and the
peaks beside it are what `buildResourceLimits.memoryMb` is declared from.
Admission does not hold memory back from other processes and does not bound a command
that violates its declared budget. Node hard limits remain a separate acceptance.
Such a result is always local and
does not replace acceptance on an execution node. `gate --evidence-out`, by contrast, is a transport
lane: a command with explicit limits without an enforcement context is rejected there before the payload
and cannot turn a local run into a transferable attestation.

`admitMemoryMb` declares what must be free for a build to start when that is less than the ceiling
it may reach, and the difference between them is the overcommit, reported with every admission.
The two are separate questions and welding them makes both unanswerable on a node with little to
spare: the margin above a build's observed peak and the slack on the admission check then come out
of one pool, which on a measured node was 706 MiB while the same build varied by 498 MiB between
identical runs. Omitting the field means the two are the same number, which is what every profile
written before it meant.

The node also declares `releaseFloorBytes`, the free disk it keeps whatever a project asks for.
The release start floor was otherwise a project declaration against a shared disk: on a measured
host ten projects each decided their own, each measuring free space as though it were the only
writer, and the machine ran out of disk once with its database going into recovery and every
application on it falling over. The two floors compose as the stricter, never as a replacement, so
declaring the node's can only make a host safer and never licenses a project to reserve less than
it asked for; the refusal names which declaration bound it. It is denominated in bytes because a
retained-release count cannot bound bytes — four generations of one deployment hold 2.44 GB of
exclusive blocks against 11.06 GB of tree, and the count says nothing about which.

Capacity admission belongs to the node authority: one registry per node, a separate lock for
the measured filesystem device. Inside the lock the repeated measurement, the bounded read of
neighbouring projects' claims, the policy decision and the atomic claim publication with directory
durability are performed. The same SHA at neighbours does not mean one claim: the identity contains the
project, the attempt UUID and the claim UUID, while the SHA remains source evidence. Different filesystem
budgets are independent.

A runner built on `runReleaseProjectCommand` reaches engine commands directly (`auto`, `prewarm`,
`verify`, `rollback`, …) and reaches the engine's own `deploy --sha …` as `release-run deploy --sha …`
(while bare `deploy` runs the operator's release of HEAD). Passing `--node-profile-file` points the
engine at the owning node profile; reserving disk separately or writing the registry is not needed.
The engine gets the node state root from this authority and automatically settles its claims after
success or failure, even if the calling process keeps living. An example call with an existing declaration:

```ts
import { runReleaseProjectCommand } from 'stitchdevkit/release';
import * as declaration from './project-config';

await runReleaseProjectCommand({
  declaration,
  projectRoot,
  args: ['auto', '--sha', candidateSha, '--node-profile-file', nodeProfileFile],
});
```

The `release-disk-reservations` registry keeps v3 claims with a native process instance; any other claim
refuses by name (`release-disk-claim-unreadable`). Settlement
under the same filesystem lock checks the claim/attempt/project/filesystem/SHA and the process lifetime
and deletes the file; a foreign resident attempt does not release the reservation. An
unavailable/corrupt/oversize registry refuses admission; an unknown namespace keeps holding its bytes.

Every admission under the same lock first removes the traces of a failed writer: claims whose owner
is proven dead (`probeProcessOwner` → `gone`), and `writeFileAtomic` staging files
(`.<claim>.json.<24 hex>.tmp`) that never became claims. The lock is taken per filesystem,
while the registry is one per node: a writer of another filesystem holds another lock and may be writing
a staging file at this moment. So a staging file is a leftover only when it is older than 10 minutes
(a write lasts milliseconds); a younger one stays until the next admission. What was removed goes into the
release journal (`→ disk reservations reclaimed: …`). An owner whose death is unconfirmed and a foreign
file are not deleted: the first keeps holding capacity, the second yields
`release-disk-registry-cutover-required`. The registry budget (4096 records) therefore remains a guard
against a leak, not a date of refusal after accumulated crash leftovers. A read outside the lock
(`outstandingReservedBytes`) deletes nothing: it skips staging names and counts dead claims as `stale`.

A reservation equals the full estimate until settlement: the bytes of data not yet written are not
measured and not subtracted. The primary error and the settlement error are kept together. There is one
registry — the node's shared registry; a project-local registry of previous suites is not read.

A refused admission is named rather than surfaced as an exit status, and carries what was required
against what was available. A build that was never admitted and a build that failed are different
events, and a consumer reading only "command failed" searches its own code for a defect that is
not there. The numbers quoted are the ones that caused the refusal: a build held out because every
slot was busy is not short of memory.

Admission binds the engine that runs the build, not the node. A consumer carries its own version,
so a node's protection is only as strong as its least-upgraded consumer: a build driven by an
engine that predates the policy reads no `build-resources`, is admitted by nothing and capped
by nothing, and on a shared node it is precisely that build which can still exhaust the machine
while its bounded neighbours wait politely. The separation of the policy from the profile is what
makes the upgrade incremental rather than a fleet-wide flag day, and the cost of that choice is
this window: enforcement arrives per consumer, in the order they upgrade. A node that needs the
guarantee needs its consumers upgraded, and knowing which ones are not is part of operating it.

A class may declare `allowedCpus`. `cpuPercent` throttles without reducing memory, because a build
sizes its worker pool from what the runtime reports about the machine and no cgroup CPU setting
changes that report — measured, both a quota and a cpuset leave the host core count untouched while
moving the affinity-aware answer. A cpuset is therefore the lever on build memory, since the
compilers that carry the peak read the answer it moves; a tool that reads only the host core count
is reached by neither, and must be told its parallelism directly.

During prepare, build and database-gates, consumer commands execute in unique systemd scopes
under one node-wide capped slice. Install, generate and component gates are included; engine-owned
Git commands, activation and running applications are not. The kernel enforces RAM, zero swap,
CPU and task limits on the entire command tree. Slot locks are kernel-held across projects and
inherited by children; no PID lease database or resident admission daemon exists. Admission also
checks measured available memory plus the build slice's anonymous memory against the aggregate budget and
serving headroom. This protects against build pressure, not arbitrary growth of unrelated,
unbounded host processes or malicious root commands.

The sequence is bounded waiting → admitted → running → scope stopped → returned. The guard
appends admission records to the same turn file that advances a parallel wave, independently of
the command's stdout. The engine maps them to stage-log evidence and `build.admission` in the
operator stream. The guard uses a monotonic clock for the queue deadline, measured wait and
command work. Start and finish records have the same command ID as the admission. A refusal or
cancellation while queued closes the wait before any command execution. The maximum scope
lifetime is `waitSeconds + runSeconds`. Cancellation
checks the canonical attempt intent while a command is waiting or running and stops its unique
scope, including forked workers. A watchdog bound to the owner's PID birth identity handles owner
death; the scope lifetime remains a kernel backstop. Completion verifies the scope is inactive
before returning. No shared-host reboot or consumer-side sleep wrapper is needed.

A missing policy reports `not-configured` and grants no resource protection; a declared class
without a node policy fails. Malformed policy, absent enforcement or effective kernel-limit drift
fails before build dispatch. The Linux implementation uses systemd's system manager, cgroup v2,
fixed Bash/flock host tools and the existing command environment; it does not put environment
values on systemd's command line. Operators validate their node policy before adoption. Other
platforms cannot claim this enforcement.

A `maintenance-required` transition is a separate durable state machine. DevKit verifies the
consumer-owned maintenance surface, quiesces the exact declared DB process inventory, creates and
verifies an idempotent backup, then records `migration-started` before invoking migrate. Target
activation is explicitly disruptive even when normal releases use zero-downtime handoff. Runtime
verification must prove every target process online before `exit`; post-exit inspection proves the
surface inactive and the process inventory running. The interval from verified enter to verified
exit, backup identity, transition operations and recovery state remain in DB evidence.
`post-activation` probes run inside this protected boundary. Explicit `public` probes run after
the verified exit, with the completed protected probe evidence available to their dependencies.
SHA, output identity, database, process health and runtime logs are proven before opening access;
public probes and their runtime log window must pass before the complete verification report and
active runtime manifest are published. The maintenance record distinguishes exit from the public
verdict through its optional exact-SHA `verification` field. See [verification phases](migration-safety.md#verification-phases).
After fresh verification the canonical record is read again before the terminal attempt
and the lifecycle receipt are published. A refusal of the fresh public check replaces the previous success
with failed evidence and explicit recovery through repair and verify, without permission for a repeated
database mutation. The parent publishes its final active manifest only after a successful maintenance
readback, cleanup and fresh verification. The fresh verifier's own publication is bound to an
independently verified runtime.

Before `migration-started`, a failure calls `recoverBeforeMutation` and accepts recovery only when
inspection exactly matches the initial surface/process snapshot. A failure at or after that boundary
does not authorize automatic old-code rollback or opening a still-protected surface. A public failure
after verified exit keeps the actual exited state and a failed public verdict; repair followed by
the ordinary `verify` command proves the active generation without repeating the mutation.
A retry after a lost migration
response inspects first: an empty pending set advances without rerunning the command; any remaining
or ambiguous set becomes explicit manual recovery.

The same operator command can recover a migration command that refused after the conservative
`migration-start` marker but before any database change. This requires the opt-in
`database.maintenance.verifyUnchanged(context, backup)` capability. Its typed
`DatabaseMaintenanceUnchangedValidation` authenticates the retained backup and returns matching
`snapshotDigest` and `databaseDigest` for the complete protected state, including schema, data
and migration history. Pending names, counts or a failed command alone cannot prove equality.
The engine checks the sealed failed candidate, exact predecessor, failed `migrate` stage and
absence of activation or content effects. It validates the database twice while writers remain
quiesced, before restoring anything.

`recover-database-maintenance --sha <failed-sha> --attempt <failed-attempt-uuid>
--serving-sha <predecessor-sha> --dry-run` performs this admission without restoring processes
or publishing a receipt. Without `--dry-run`, recovery uses the existing maintenance capability
to restore the predecessor, authenticates its fresh native process instances, and runs ordinary
protected/public verification. Failure closes the maintenance surface. No migration or seed runs.
Success writes a distinct recovery receipt and projection with `source.boundary: command-refusal`
and `recovery: verified-without-mutation`; the original failure, marker and SQL evidence retain
their bytes. This proves the predecessor restored, never the failed candidate activated. A corrected
candidate still has to apply its own pending migrations. The recovery database proof is a union:
readers narrow it through `DatabaseMaintenanceRecoveryValidationSchema` for completed SQL or
`DatabaseMaintenanceUnchangedValidationSchema` for a proven unchanged database.

An already performed and separately owner-authorized recovery of the predecessor is accounted for by
an explicit mode of the same command: `--acknowledge-operator-recovery --operator-receipt
private/operator-recovery/<operation-id>/receipt.json --operator-receipt-sha256 <sha256>`.
The original `--sha`, `--attempt` and the current `--serving-sha` are required. The capability
`database.maintenance.verifyOperatorRecovery(context, input)` checks the owner's authorization,
the original failure/source/backup and the read SDK private receipt. The returned strict
`DatabaseMaintenanceOperatorValidation` binds `sourceDigest`, the original `backup`,
`operatorReceipt: {relativePath, digest}`, `operationId`, the actual `restoredAt`,
`approval: owner-authorized-external-recovery` and `databaseEquality: not-established`.
A missing historical baseline is not substituted by a late snapshot and does not become an equality proof.

This mode requires an already open healthy predecessor with working writers. The SDK checks
that the original documents and the receipt are unchanged, the native process identities and the ordinary
protected/public probes; it does not call maintenance enter/exit, stop/start processes or run SQL. Dry-run
does not write verification/receipt. Success keeps a separate projection `recovery: operator-restored`;
a repeat after a lost answer checks the live state and returns the same receipt.
The original failed SHA stays immutable and is refused before prepare; the next new SHA must
create its own backup before SQL. The ordinary full-state `verifyUnchanged` does not use this mode
as a fallback. Readers of the third proof variant use
`DatabaseMaintenanceOperatorValidationSchema` and keep the explicit absence of database equality.

A declared content capability adds `migrate → backup → inspect/apply authorized content → verify
fingerprint → build` without teaching the engine consumer catalog semantics. Protected overwrites
require exact `--content-overwrite <scope>` intent in the sealed plan. Durable markers advance
through `planned → backup-complete → applying → verified`: retries may resume before `applying`,
but an interrupted apply is never repeated blindly. Content progress and final state are separate typed evidence
and sets the same conservative recovery boundary as a database mutation. The rehearse/deploy split
refuses this mutation-before-build path and directs it to `auto`.

For a dispatched Actions release, source preparation is pulled forward without moving a safety
boundary: after planning, production runs `prewarm` (`sync → frozen install → generate`) while the
hosted exact-SHA checkout runs the selected source gates. Both use the production lock or the
workflow concurrency group that owns them. The terminal result contains the real `prewarm` and
`source-gates` intervals, bound to the same workflow run, so overlap is visible rather than
subtracted by hand. The subsequent `auto` run resumes the marked candidate, executes builds and
all remaining stages in their canonical order, and activates only after gate evidence validates.
A failed gate leaves an unsealed candidate; ordinary interrupted-candidate cleanup removes it.

A prewarm also builds the candidate when the plan leaves the node no artifact gate of its own and
no stage has to change the database before the builds (`prewarm-build`): the build caches are
restored, reused outputs bound or copied, the build commands run, all while the source gates
still run elsewhere. Measured on one consumer, the node installed in 39 s and then stood idle for
the eight minutes of the source gates, with 85 s of builds and 23 s of hashing still ahead on the
critical path. The builds do not depend on the gates' verdict and change nothing that serves. The
candidate stays unsealed: it has no metadata, so nothing activates it and no release of another
commit adopts it. The marker keeps what the tree does not hold (`prebuilt`: build input
fingerprints, a digest of the release environment, the environment file linked into the candidate
and the runner, the state of that file, the serving release, cache outcomes, reused-output
bindings, artifact operations, the time the build took). The prepare that follows takes the outputs
only for the same fingerprints, the same build environment and the same serving release; any
difference discards the candidate, and it is prepared again from sources. An environment file
changed since the prewarm is named as the cause, by its path
([selective publication](selective-publication.md#the-environment-file-a-reused-output-was-built-with)).
Clearing interrupted candidates excuses the untracked files of a candidate whose marker records a
build, so a red source gate does not leave a directory that stops the next release; a changed
tracked file still refuses. The node's own gate caches are neither restored into nor published
from a prebuilt tree. The prepare resolves the commands and checks the tree as after a build
(`prebuilt-check`), and names the builds in its breakdown as `prewarm-build` with the time they
took in the prewarm. A gate the node runs on the candidate runs before its builds, on a tree
without outputs, so a plan with such a gate keeps its builds in the release; and when the source
gates bring no evidence, so that every gate of the plan runs on the node, the prebuilt candidate
is discarded and prepared again from sources (`discard-prebuilt`). The optimisation never decides
whether a release happens.
Direct releases overlap prewarm with only their explicitly declared source gates; local releases
execute their gates on the candidate. The overlap ends before the release answers
(`gatesBesidePrewarm`): gates that refuse stop the prewarm — between its steps and in the command
it is running, whose staging on the node is removed — and the refusal is answered once the prewarm
has stopped, so nothing is built into the checkout, staged on the node or prepared there for a
release already refused. A prewarm that fails first waits for the gates and then fails the release.

Cleanup snapshots `git worktree list --porcelain -z` once and classifies every direct release
child. Registered clean roots are removed through Git; registered dirty/locked/ambiguous roots
fail closed. A sealed orphan absent from the registry may be removed directly only after canonical
realpath, SHA metadata, Git commit and `.git` administrative marker prove engine ownership. Active,
retained and process-bound roots are never eligible. Repeating cleanup is a successful no-op, and
per-candidate classification, strategy and outcome remain in the receipt.

For a registered systemd generation, the removable artifact set is derived from that
release's typed runtime manifest, never from the current project declaration or a directory
wildcard. Cleanup snapshots and removes only the exact engine metadata, passport and declared unit
files before canonical `git worktree remove`; if Git refuses, every removed file is restored with
its bytes and mode. An undeclared sibling, symlink, oversized file, dirty worktree or locked
registration remains a typed refusal.

Projects can opt into `retention/v1`, which raises the default generation floor to active plus one
rollback generation and adds per-class byte budgets, filesystem high/low watermarks and minimum
free-space targets. The planner canonicalizes exact artifact identities, bytes, digests, ownership,
lifecycle and hard pins into an opaque `rgp1_*` receipt before mutation. Execution revalidates the
complete inventory and each selected item; drift returns `stale-plan` without mutating anything. An
artifact that cannot be judged is never selected, and the ones beside it are judged by their own
evidence; `ambiguous-owner` is returned when nothing beside it was left to select. An unreachable headroom target is not
one of those: the selected items are carried out and the shortfall is reported as `blocked-pins` or
`insufficient-headroom` alongside what was reclaimed, the bytes still missing and the pins holding
them. Existing declarations without the versioned policy retain their historical
`retainedReleases` semantics, so adoption is additive rather than a silent retention migration.

A node bounds what any project keeps with the setting `kept-releases` (1 to 10, absent when the node names
none). The number that stands is the
smaller of the project's own (`retainedReleases`, raised to the serving release and the
`rollbackGenerations` of its retention policy) and the node's: a project that declares four on a
node that holds two keeps two. One means the window holds the serving release alone, so nothing is kept
to roll back to unless a pin holds it. The ceiling lowers the window that fills the generations a rollback can use; it does not release
a generation a running process is bound to, a manifest names or an unresolved attempt holds, and those
are the `exceeded` verdict's generations, each with its pin. The cleanup report carries the project's
number, the node's ceiling, the generations kept and, in the release output, the generations the
ceiling took (`node retention ceiling 2 applied: the project declares 4, keeping 2; taken by the ceiling …`):
only the releases the declaration alone would have kept, not every release the pass removed. In the
`exceeded` verdict the serving release comes first, then the window, then what only a pin holds, so
after a rollback the excess is never the release that is serving.
A file that is there and cannot be read, or is not JSON, stops the pass (`node-release-retention-unreadable`, with
the file's path): a retention that guessed the ceiling would keep what the node said not to.

`ambiguous-owner` means something in a scanned root the inventory cannot judge — a name whose shape it
does not recognise, or a release whose metadata is damaged or whose receipt names another release —
not the deployment ownership registry, which the walk never consults. The name misleads and is left
alone because it is already written into plans on production nodes. The engine's own bookkeeping in
those roots is declared by name (`ownBookkeeping`) rather than inferred: an unknown dotfile from a
stranger is exactly what `ambiguous` exists to surface, so hiding dotfiles as a class would defeat
it. The pass says each one with its path and the reason (`! not judged, so kept; …`), and it stays until
somebody removes it by hand.

One such artifact used to stop the whole plan. Measured on a production node at 96 % of its disk: a
release of three weeks before had a receipt with a field a later engine no longer knows, and seven
cleanups in a row kept eight generations of a project that holds two. So a receipt is asked only whose
it is, and what cannot be judged stops nothing but itself. The serving release is the exception: the
window and the pins are counted from it, and while it cannot be judged every release is kept.

The cleanup runs in a unit of its own after the release has answered, so its verdict is in a journal. A
release therefore says itself, when it schedules the cleanup, that more generations stand on the node
than are to be kept (`! retention exceeded: 8 releases stand on this node where 2 are to be kept; …`) and
what the last cleanup met. One generation above the bound is the one this release has just replaced and
is not said.

A run that returns `ambiguous-owner` decided nothing, so its intent is `deferred` rather than
`completed`: the plan is dropped so the next run plans against an inventory it can finally read, and
no attempt is spent, because attempts bound work that cannot be planned and this work was not tried.
An intent may also be requested without publishing anything — `release gc --schedule` against the
release the node is serving — which is what makes an out-of-band condition curable before the next
release rather than after it. Scheduling never displaces a request that is pending, running or
deferred: overwriting one would throw away a durable plan mid-execution to ask for what it is
already doing.
Historical successful activation receipts remain durable evidence but do not define live
reachability. Release-root pins come from current runtime bindings, explicit active-manifest
rollback identity and unresolved activation/invocation intent; projects may explicitly configure a
larger rollback generation floor.

The active registry records the release it replaced as `rollbackReleaseSha` on every publication,
including an explicit rollback. This is a live operational pin rather than immutable history: after
`A → B → C → rollback B`, C remains available for canonical reactivation, and the next successful
publication advances the pin. The retained manifest's original predecessor is only the historical
fallback for registries written before this field existed.

Canonical reactivation also retains the exact content-bound rehearsal receipt written when that
candidate was prepared. The candidate stage validates its checksum, target SHA, runner identity,
plan, gates, build inputs, runtime manifest and expiry without resealing the retained output tree.
Immediately before any supervisor mutation, activation measures the selected output once and
compares it with the digests sealed in that receipt. Missing, foreign, stale, malformed or mutated
evidence therefore remains fail-closed, while `rollback → reactivation` avoids duplicate full-tree
scans on the prepared-activation critical path.

Each release root is measured into `release-tree-inventory/v1` once per planning transaction.
Identity streams canonical path, inode kind, mode, size, file content digest and symlink target;
mtime is deliberately not identity. Evidence separates logical, exclusive and externally shared
bytes. Planning carries that immutable digest, and execution rechecks only the selected deletion
boundary immediately before removal; a same-size byte substitution returns `stale-plan` rather
than becoming a deletion authority.

Completed maintenance publishes that inventory under the exact release SHA in its immutable
maintenance receipt. Capacity admission reads the stable receipt first and uses a retained
completed intent only as a compatibility fallback; it never depends on the mutable intent surviving
compaction. A deferred lifecycle receipt therefore remains an honest record of what happened on the
release critical path while the completed maintenance receipt is the durable serving-size proof.
Every completed cleanup also indexes each measured retained generation atomically under its own
artifact SHA before reporting terminal success. Publication and byte-for-byte verification happen
under the runtime-manifest registry lock; missing, foreign or changed root identity refuses the
boundary rather than returning an unrepeatable cleanup result. The index separates the identity
being proved from the release generation that happened to measure it, so an immediate pending-GC,
rollback or reactivation consumes exact-SHA evidence without a later maintenance pass or another
retained-tree walk.

That index is a derived cache, not retained evidence. It exists exactly while the direct immutable
release root and its matching `.release.json` identity exist. Maintenance removes an orphaned index
after the root disappears; receipts and their opaque references survive on their own retention
boundary. Keeping an index after its only legal read target is gone would grow runtime state without
making any historical proof more readable.

Steady-state maintenance consumes that index for generations already pinned by the live process,
active manifest or explicit rollback boundary. It first proves the direct immutable root and its
`.release.json` SHA; malformed, foreign or digest-less evidence falls back to measurement. An
indexed artifact never becomes deletion authority: every unpinned candidate is measured strictly
and its exact boundary is checked again before quarantine. The console carries only bounded counts,
bytes, source counts, five largest artifacts and the report digest; the complete plan remains in the
durable maintenance intent/receipt.

`inventoryClasses` attributes duration, artifact count, known bytes and measured-versus-reused
counts to the closed classes `release-root`, `prepare-cache`, `build-cache`, `gate-cache`,
`evidence`, `capacity` and `dependency-store`. A collector that does not measure bytes reports
`null`, never a plausible zero. Class durations name their own work boundaries; dependency-store
collection happens under runtime-state and is not fabricated into the aggregate inventory timing.

Completed durable maintenance also emits `nmr1_*`, a content-bound opaque reference to its exact
cleanup report. `node-maintenance-receipt-read` resolves it only through the registered host catalog
and fixed maintenance roots. Missing, expired, oversized, malformed and identity-conflicting bytes
are typed outcomes; callers cannot select a runtime root, path, executable or shell fragment.

Publishing a prepare cache is abandoned the moment it costs more than the cold preparation it would
save, and what the abandoned attempt measured now outlives it. The record is a bound and not a cost —
publication is cut off at its deadline, so the number is about the deadline rather than the work —
and it supports exactly the comparison it is used for: publishing did not finish within
`unfinishedWithinMs`, so it will not finish within anything shorter, while a longer install is a
question only the machine can answer and is asked again. It is identified by the cache key, so
different bytes earn their own attempt, and expired by age, because the cost belongs to a disk that
can be replaced. A publication that finishes deletes the refusal that preceded it. Without this a
node whose cache cannot be published repeated the full copy every release, forever, and
`coldPrepare` — one boolean for two unlike facts — kept it permanently on the loose SLO budget:
`slo.coldPrepareReason` now separates `no-cache-for-this-key`, `cache-not-worth-publishing` and
`preparation-too-cheap-to-cache`, and the cold-path excuse is never granted to the second, because
that excuse exists for a cost paid once.

Frozen preparation outputs already declared by `prepareCache.candidatePaths` are materialized into
the node-owned content-addressed dependency store before candidate sealing. No second consumer
declaration exists. Objects are keyed by content digest plus mode and release paths are hardlinks;
the filesystem link count is the durable refcount. Removing one generation therefore preserves the
active/rollback links. Cleanup removes an object only when the store owns its last link. Relative and
absolute symlinks whose resolved target stays inside the exact release root are preserved but never
traversed or admitted as object selectors. Spelling is not authority: a link escapes only when its
resolved target escapes. Escaping symlinks in either form, special inodes, cross-device
materialization and corrupt objects fail closed, and cleanup evidence reports
logical/exclusive/shared inventory bytes plus object/ref collection.

The first measured materialization also publishes a runner- and prepare-key-bound topology
manifest: exact roots, directory children and modes, symlink targets, file modes/sizes and the
content-store object identity. A later selective candidate with the same immutable preparation
identity validates that bounded topology and the engine-owned object fingerprints before replacing
its prepared files with hardlinks. Validation is read-only before the first replacement. Missing or
changed topology, mode, link target, object identity, runner or preparation input falls back to the
full measured proof; evidence says `measured` or `reused` and records the refusal class and duration.
The manifest is stored gzip-compressed (`<digest>.json.gz`); an uncompressed `<digest>.json` of an
earlier store form is not read, and reuse reports `evidence-invalid` naming the file, after which the
cleanup pass removes it.
Fresh proof walks topology once, then hashes and publishes regular files in bounded batches; every
file still carries exact content, mode and object fingerprint identity. The receipt separates
`dependency-topology-walk`, `dependency-content-hashing`, `dependency-object-publication`,
`dependency-manifest-publication` and final `candidate-digest` wall time, so a cold-path regression
names the operation that consumed the budget instead of hiding it under candidate sealing.

### A pin lives exactly as long as the rollback into it lives

The intent is written before activation and removed when activation succeeded. A release that failed on
activate, verify or in cleanup itself left the intent forever — and with it pinned forever its generation
and all generations the intent named. This is monotonic growth on exactly the machine where failures
happen: measured on a live node, a project with three declared retained releases held eight generations
of ~1.6 GB each on a disk filled to 97%, while cleanup reported `release-removal=0.0s` and
collected nothing. The more often a project failed, the more it held.

A pin exists to protect a rollback that can still happen. As soon as the serving release
has its own completed activation evidence (`processActivation` is present, the intent is removed),
an intent written by an earlier attempt protects nothing: there is nothing to roll back into. The real
rollback proofs are held by name — the serving release's own bindings and snapshots and the
generations pinned by the manifest registry — not by the fact "an intent was once written here".

Unresolved attempts have the same shape. A failed attempt keeps its report, not its release tree:
the report lies in `attempts` and is kept in any case, while a generation's gigabyte and a half is worth
keeping only while one can still act on the failure. A running attempt is exactly that case, and it
stays pinned.

### A generation the rollback cannot reach is not a rollback generation

Generations are kept so that a rollback has somewhere to go. A generation on which a rollback would
refuse is kept for nothing and on a small disk takes the space the next release needs: measured on a
node, five trees of 1.6 GB each with one declared rollback generation, and the release kept as the
rollback generation was one on which `deploy --rollback` refuses by identity.

`rollbackReachRefusal` (`engine/stages/rollback-reach.ts`) names two refusals, both of the rollback
itself: the release is sealed under another deployment identity (a trace of an identity cutover,
`rollback-target-identity-differs`), or the deployment holds a runner for the serving release while
this release has no runner (`rollback-target-runner-missing` — a rollback starts the target's runner).
Such a release gets no `rollback-generation` pin from the manifest registry and takes no place in the
minimum of generations. An unknown side refuses nothing: an unreadable manifest is not proof of
another identity, and without a runner at the serving release no conclusion is drawn.

Deleting a registered worktree refuses on "dirty" content, because that may be
the only copy of an edit made on the node. A rewritten tracked file in a release the rollback
cannot reach is not that: nothing will run it again, and the replaced bytes are in Git. The case is
real — an identity cutover rewrote the old name inside every previous release root, and each of
them looked edited by hand and refused forever. For an unreachable release, changed
tracked files do not prevent deletion, while unknown untracked content still
refuses. The old release's manifest is read leniently: a mismatch with the current schema does not bring
the deletion down, but only leaves the unit artifacts among the divergences.

### A ceiling that is silent is worse than a missing one

`retainedReleases` was a ceiling only when nothing broke, and the only way to learn otherwise
was to look at the disk: cleanup reported a no-op, while the artifact list
consisted of items each of which looked justified on its own. So the verdict
is now spoken: `retention` in the report names the declared number, the retained number, the status
`honoured | exceeded` and for each generation above the line — which pin holds it and for what reason.
On `exceeded` the line is also printed to the console: the condition all this exists for is a node
that is running out of disk, and this console is read by whoever may still be in time.

The verdict is computed from what remained on disk, not from the plan: a generation whose deletion was
refused is retained with the reason `removal-refused: <cause>`. A judgement by the plan alone said
`honoured` about a node that held five generations out of two.

### A release that will not fit is refused before the first byte

A refusal before the start is cheaper than a rollback, and incomparably cheaper than a shared outage of
the node: on the same host it was the database, not the release, that found the end of the disk. A
project declares `retention.minimumStartFreeBytes` — the free-space threshold below which a release does
not start. This is a **separate** number from `minimumFreeBytes`, which
means "free no lower than this": one declared number cannot carry two jobs, otherwise a project
that declared a garbage-collection threshold would start getting refusals it did not ask for. The field
is optional, so a project that did not declare it behaves exactly as before and does not even pay for
the directory walk.

The second number is measured, not estimated. What is measured is the serving release root: an artifact
of the same kind, built by the same project, on this very node. So the claim is about facts and a
threshold, not about the future: F is free, a release root here weighs N, the project refuses to start
below L. It can still be wrong for a release that added a large dependency — and that is exactly why the
refusal names what was measured rather than announcing what will happen.

There is no serving release — the first release on the node — so there is nothing to measure, and this
is said rather than replaced by a number: a refusal built on a guess stops rollouts that would have
passed.

The check stands after the collection of interrupted candidates and before `worktree add` — at the moment
the first byte of the new checkout would land. A run stopped there leaves the node exactly as it
found it: there is nothing to roll back and nothing to clean up.

### A release that did not become serving gives its root back

A release root is the checkout together with the build outputs; measured on one production node, 2.9 GB.
A run that failed before the release became serving left it lying there. Retention would have collected
it, were it not for the run's own pin: an attempt is written with status `running` while its stages run,
so the cleanup of a failed run read its own record and pinned the root it had itself just
abandoned. Only the next successful run could take it — on a node without space that is a run that does
not come: the attempt failed *because* the disk was full, and what it put there made the next
attempt even more likely to fail. On that node the exhausted space was discovered by the database:
Postgres could not write the end-of-recovery checkpoint, panicked and restarted for eight minutes, and all
the machine's applications went down, not just the one being released.

The check is "it was activated and rolled back from", not "it was not activated": in the incident the
release was in fact activated, because activation precedes verification. A completed rollback makes it
abandoned — the previous one serves, and nobody will roll forward into these bytes; a repeat of the same
sha would build the same bytes and fail the same way, so the fix is another commit with its own root.

A failure **before** activation is the opposite case, and it keeps the candidate: there the bytes are the
prepared candidate that the next attempt on the same sha reuses (a refused gate, a broken install).
Throwing them away means throwing away the install and build that the warm retry exists for. After that
the candidate is managed by retention, like any other cache. A release that still serves is never called
abandoned: this covers the `manual` policy and an unfinished rollback; the `rollback` command and a run
that did not fail are excluded entirely. The other pins act as before — active, manifest, process-bound,
the retention window. The one pin that protects nothing is removed, not the release.

Separately, the retention window was fixed: it counted directories, and the newest directory on a node
that has just dropped a release is the failed release. A checkout that nobody ever served took a
generation slot and displaced the real rollback target. The bytes are only half the price; the other half
is a good generation displaced by a tree that cannot be rolled back into, because nothing ever worked in
it. Now a root without a single piece of activation evidence does not count as a generation — that is
exactly the state a run killed in the middle of its work leaves. There is one exception: the release for
whose sake cleanup was called. Between `prepare` and `activate` the candidate is unserved by construction,
and in a full run its own `running` attempt says so — but a direct call of the stages and a deferred
collection have no attempt. The absence of metadata is not an answer: such a
root is an interrupted candidate, it has its own deletion path and its own proof of cleanliness.

What was freed is spoken: `reclaimedUnservedReleases` in the report names such roots separately from
`removedReleases`, because these are different facts, and from a single counter the reader cannot tell
"a generation got old" from "a checkout that never served took a slot".

A release root is a `git worktree`, so deleting the directory by hand leaves the registration, and
the next `worktree add` to that path exits with 128, naming the command but not the remedy. And deletion
by hand is not exotic: it is the obvious move of an operator looking at a full disk with a checkout that
nobody will ever serve. So before creating a worktree the engine itself removes a registration that
Git has declared `prunable` — that is Git's own verdict that the directory is gone. Not a blanket prune:
a registration Git considers live stays untouched.

### A plan that cannot free everything frees what it can

The execution gate stood on `plan.status !== 'ready'`, and `ready` means "the planned bytes were enough
to reach the watermark", not "the planned items are correct". They are correct in any case: each was
selected by a loop that already required the artifact to be ours, unpinned and outside the retention
window. A pin on *another* artifact does not make this item any less deletable — but a shortfall cancelled
decisions it had nothing to do with, and a partial release of space, exactly what a full disk needs, was
unreachable by construction.

Measured on a node at 100% of 150 GB: a project with three declared retained releases held nine,
the plan marked eight worktrees as `capacity-pressure`, deleted none and reported
`completed | removed 0`. The two largest release holders on the same node were blocked the same way.
The operator learned about it from `df`.

Now `blocked-pins` and `insufficient-headroom` mean "did as much as we could": the deletions
are executed, and the result carries `plannedArtifacts` — the denominator `removedArtifacts`
never had — the remaining `deficitBytes` and `deficitHolders`: the holding artifacts by name, with
class, size and pins, heaviest first, plus `deficitHolderCount` if not all are named.
The shortfall is also spoken to the console, beside the retention verdict.

One deletion refusal no longer stops the others. Previously the first release that could not be deleted
left all the following ones in place, and the cause was lost on the way to the report — the cleanup log
said only `partial` and the sha. Now deletion goes on, every refusal is recorded in `refusals` with its
cause (the first also in `failure`), and the cause is printed to the console and in the error
`Release cleanup partial: <sha>: <cause>`.
From the operator's machine the cleanup is started by `bun run deploy gc`: the runner of the current
checkout is sent to the node and performs `gc --schedule` for the serving release without the production
lock — the cleanup itself yields to a release, and would take its own lock for a competitor.

`ambiguous-owner` is a different case: something could not be judged and nothing beside it was left to
select, so there is nothing to execute, and the status must survive to the report to say so.

The very combination that gave the false reading is now unsayable: the result schema refuses
a record with status `completed` if a deficit remains or if the deletion list is non-empty while nothing
was deleted and nothing was absent. `removedReleases: 0` can no longer mean both "there was nothing
to delete" and "there was something, but it was not done".

Release-tree sizing is a streaming directory walk rather than a materialized path inventory or a
global entry-count cutoff. Ordinary immutable Bun/Next trees may exceed 100,000 entries without
changing caller authority or memory growth. The walker never follows symlinks, deduplicates regular
hardlinks, rejects unsupported inodes and bounds directory depth plus the hardlink identity index.
Deferred GC persists a typed `failureCode` for those bounded refusals and retries the same failed
intent after the unsafe inode or evidence is repaired; no manual release-root deletion is needed.

The already identity-proven active and process-bound roots use a separate live-pinned sizing mode.
An entry disappearing during the walk or a directory changing while it is open produces bounded
`live-tree-churn` evidence in the cleanup receipt instead of turning a non-deletable runtime cache
into a release failure. Before every delete wave those roots are still required to exist at their
exact canonical path and carry the exact release identity, but their mutable cache bytes are not
used as deletion authority. Every eligible release and every cache/evidence deletion candidate
continues to use strict inventory; concurrent disappearance, inode substitution, symlink drift or
directory mutation fails closed before removal.

GC intents remain durable and retryable, and `readReleaseGcStatus` projects only bounded aggregate
counts, bytes, plan identity, outcome, deficit and inventory failure code. It exposes no runtime
path or deletion selector.

The launcher holds one production lock through activation, fresh verification, final evidence and
persistent runner publication. The lifecycle atomically publishes a SHA-scoped cleanup intent
instead of deleting release roots. After the verified result is complete, a transient maintenance
unit executes every pending or failed intent idempotently without owning the deploy lock. Inventory
checks that lock every bounded entry batch: an admitted release makes maintenance yield, releases
the runtime-manifest registry lock and leaves the same intent pending without spending an attempt.
Deletion authority remains serialized by the registry lock, but the destructive section is an
atomic rename into the engine-owned maintenance quarantine plus Git registry pruning. Slow physical
byte draining happens after that lock is released. A partial failure records operation, artifact,
expected identity, observed identity and cause; the quarantine is durable. A pass refused by one
artifact still drains what is already in the trash — earlier leftovers and what it renamed before
the refusal — and then reports the refusal, so one release that keeps refusing cannot hold the
trash. Only a drain that fails itself leaves entries for a retry.
A release's state links are judged by what the engine wrote, not by today's declaration: an
untracked entry that is a symlink to exactly the relative path of `<state root>/<entry>` is the
placement an older declaration bound, and does not make the worktree dirty. The environment link
is judged the same way: an entry that is a symlink to exactly the absolute path of the environment
file is the link the engine wrote, under whatever name the project declared then. Any other file,
directory or link under that name is still unknown content and refuses.
The removal reads `git status --porcelain -z --untracked-files=all --ignored=matching`, so a name
with a space or a non-ASCII byte is the name the engine compares rather than a quoted stranger, and
ignored content reaches the judgement. Ignored content is judged against
`.release/prepared-ignored.json`, the ignored entries the engine recorded when the preparation
ended and before anything ran from the release (`engine/prepared-ignored.ts`). An entry it covers —
the same entry or a path inside a directory entry — is the preparation's: dependencies, build
outputs, restored caches, generated code. One it does not cover was written after the preparation,
by something that ran from the release, and refuses like an untracked file: an application that
keeps its state in an ignored directory of the release root holds the only copy there. Names cannot
draw this line (a build writes names nobody declares, an application writes under a name the
project ignores), and neither can timestamps: a restored cache keeps the times of the build that
made it, and an application started for verification writes before activation. A directory the
preparation recorded is the build's whatever is added to it later; that is the boundary. A release
prepared before the inventory existed tolerates its ignored entries and the removal record counts
them as not judged; such releases leave with the retention window. An inventory that exists and
cannot be read refuses.
Scheduling failure does not rewrite a successful production result; the durable intent remains
retryable.
The same boundary applies after a failed stage: its terminal attempt schedules GC with the exact
abandoned release identity, records zero synchronous inventory/removal work and returns without
walking retained trees. Maintenance still performs the full fail-closed inventory and physical
removal; a multi-gigabyte worktree cannot keep a decisive release failure non-terminal for minutes.

While the lock owner runs, `state/runtime/control/active.json` names its project SHA, attempt id,
PID, transport run, command and current stage. A second request for the same SHA reports that
identity instead of starting duplicate work. `deploy cancel --sha <sha>` transfers only the
current runner and writes a SHA/attempt-bound cancellation intent. The engine observes it between
stages, never by killing a migration or activation mid-operation; cleanup still runs, the attempt
ends with `ReleaseCancellationError`, and both active/cancellation control files are removed.

Failures before activation leave production untouched. Activation/verification failures recover
only the selected process set according to declared database policy. Durable attempts and release
receipts record exact SHA, plan, candidate, gate evidence, mutation evidence, actions, probes and
real timings.

A failure is recorded as a class and as a sentence. `failureKind` names the constructor, which does
not separate an activation refused by a binding mismatch from one refused by an unhealthy process —
both are `AggregateError` — so `failureDetail` carries the flattened cause chain, bounded, and the
same sentence is what the console prints. Stage wrappers keep their message and attach the precise
refusal as `cause`; without following the chain, an activation that refused a healthy process
reported only the stage it refused at. Refusals that compare two values name both sides — observed
release against expected, observed root against expected, the status a process was in — except for a
release environment, where only the differing keys are named, because the values are credentials and
the sentence is written into a durable record.

Before publishing the initial `running` attempt, the engine resolves one complete ordered
`plannedStages` route from the command, active-release state and sealed component/database/content
plan. Stage numbering derives only from this list. The initial lifecycle event exposes it at
transition ordinal zero, and every later attempt, lifecycle event, verified receipt/event and
command result carries the same value. Completed route stages must preserve its prefix; cleanup is
the only stage allowed to terminalize a failed route early. A verified receipt/result must match
the entire plan exactly. Evidence predating this contract parses with `plannedStages: null`, which
means unavailable rather than an empty deployment.

How an attempt says it finished, because two readers have misread it: completion is
`finishedAt`, written whenever the status stops being `running`; a receipt additionally
carries `verifiedAt`. There is no `completedAt` anywhere in release evidence — the only
field of that name belongs to the bootstrap seed marker, a different object. The `stage`
field names the last stage that executed, and on a successful release that is `cleanup`,
which is terminal; it does not mean the release stopped there. `workspace` is likewise
absent from the verification report rather than null: the working clone is synchronised
after verification, so the outcome lives in the attempt, which is where to read it.
Lifecycle receipt v3 gives every stage a unique identity, links its append-only `attemptId` and
records deferred cleanup plus fresh verification. Attempts retain plan, candidate, DB evidence,
process activation, failures and timings under `runtime/attempts/`; `last-release-attempt.json`
remains only the convenient latest projection.

An operator-owned invocation additionally receives an atomic observational pointer under
`runtime/invocations/<invocationId>.json`. It contains only the exact attempt/log basenames and
never participates in planning, migration, activation, rollback or production verdicts. The
watcher reads that pointer in O(1), then parses the authoritative attempt. Pointer publication is
fail-open because observer availability cannot change a release result; absence becomes
`observation-failed`. Fail-open is not silent: the reason is carried in
`invocationIndexFailure` on the attempt, the lifecycle receipt and the command result, because a
failure that is only logged is invisible in the one case it explains — the watcher reports
`observation-failed` and the operator starts debugging a release that succeeded. Every state
transition rewrites the attempt, so a failure at `running` reaches the terminal evidence; a
failure on the terminal write alone is the single unrecorded case, and it is also the one where
the pointer published earlier already names this attempt. Runtime cleanup removes pointers older
than 30 days while append-only attempt verdicts remain retained.

## Exact source and immutable outputs

Runner, source bundle and plan are checksum-bound before transfer. The source bundle imports the
exact remote Git SHA into `/srv/<project>/releases/<sha>`; the active repository and `current`
release are never build targets. Frozen install and builds execute inside that candidate.
Exact commit availability and branch/snapshot provenance precede passport reads and node
root/port ownership. Git, blob, JSON and declaration failures refuse before ownership; a valid
passport without placements explicitly permits allocation. Retained deploy/rollback use sealed
local sources without fetching. Production lineage validation follows ownership resolution and
does not fetch a second time.
`engine/release-admission.ts` reads an existing runtime placement without issuing it. Unfinished
database maintenance refuses before source import, including projects whose root was issued by
the node. Rollback checks the retained metadata and serving identity before its passport, so a
missing target, an active target and an identity cutover keep their specific refusal. A rejected
source on a known root uses the ordinary terminal attempt and deferred GC lifecycle; a fresh node
does not receive ownership just to record a rejected request.
Gates execute on one of two cold-by-construction benches: the immutable candidate, or the hosted
exact-SHA checkout of the Actions run driving this release. A locally produced attestation cannot
substitute for either: local benches are warm by nature — leftover `node_modules`, ambient
environment, months-old workspace links — and reuse of such evidence once let a consumer release
for days without a single real gate execution. Historical `reused` evidence parses; nothing
produces it. Activation never rebuilds.

An output owned only by an unselected process is not copied into the new candidate. The candidate
records its exact prior `sha`, canonical `releaseRoot` and output digest; candidate validation
rehashes that boundary once per invocation, activation carries the verified identity forward, and
the process binding pins the prior root through cleanup and rollback. A missing root, changed byte,
binding disagreement, selected-process ownership or path outside the canonical release root fails
closed before activation. The rehearsal receipt separates candidate `outputTrees` from
`reusedOutputBindings`, so absence in the candidate is explicit evidence rather than an omitted
check.

A reusable build output that is not exclusively owned by an unselected process is still
materialized in the candidate with relative symlinks preserved and verified byte-for-byte. Build
caches overlapping reused outputs are skipped. Destination presence is sampled before local gates;
a gate-created root may be removed only when its exact inode evidence still matches, while any
pre-existing collision remains unauthorized. Transport-owned gate evidence grants no removal
authority. Declared runtime-state paths remain excluded from immutable output identity and are
materialized only for outputs the candidate actually serves; a retained prior process keeps its
prior runtime-state identity with its prior root.

Capacity preflight reuses the active SHA's digest-bound inventory from the latest verified
lifecycle receipt. Missing, stale or malformed evidence falls back to the fail-closed streaming
walk. Rehearsal evidence attributes release-tree inventory, reused-output copy (including an
explicit zero-byte `not-copied` result) and final candidate digest as separate measured operations.

Exactly the same exclusion applies to the digest of the output tree, and this is one rule, not two.
Previously `prepare` knew that a declared runtime-state path belongs to the release, not to the build — it
cut it out of the reused tree and out of its own comparison — while `hashOutputEntry` hashed the symlink
by its link text and applied no exclusion. The link text contains the release SHA, so for two
releases of the same reused bytes the digests could never match. `activate`
compares exactly these digests when deciding whether a skipped process can keep its binding — and
a per-component release that skipped such a process failed **always**: on an empty diff, on a healthy
host, with a correctly computed plan, with the message `Skipped process output differs from its runtime
binding`. The only working path was `--force-full`; at a consumer it measured 391 seconds
against about fifteen of work actually needed.

The rule lives in `omittedRuntimeStatePaths` and is taken by everyone who hashes the output tree;
`hashOutputTrees` requires `project` as a mandatory parameter, so a new caller is a compile
error, not a third silent idea of what belongs to the tree. The exclusion is strictly
inside the output: a declaration naming the whole output as runtime state would hash to an empty
tree and lose its staged copy — a quiet answer to a declaration that deserves a loud one.

A binding written before the rule appeared is reconciled once and on the strongest evidence
available: the tree hashes identically to the record when **every** entry is counted, including those
the rule now excludes. Everything else, including a real write into the tree of a live process, falls
into the previous refusal `Skipped process output changed in its runtime root`. The reconciliation is
self-limiting: the already reconciled digest is written, so it does not fire twice for one binding, and
for a project without declared runtime-state paths both rules coincide and it does not fire at all.

### Where the declared state lives

`stateDirectories` declares directories that outlive a release. Inside the release root each of them is
**a symlink to the corresponding directory of the state root**, relative, created after the build and
before activation. So a relative path (`./data/bot.db`), resolved by the application from its own
working directory, lands in persistent state, not in a release that rotation will delete.

The guarantee is exactly this: a declared state directory is never content of a release. Previously it
became one — an application writing by a relative path created an ordinary directory inside the
immutable release, and nobody caught it: the database grew for a day and a half inside a retained
release, beside it in the state root lay an untouched orphan of the same name, and first-host, preflight
and verify were green. With `retainedReleases: 3` the next pair of releases would have deleted the live
database. The systemd read-only sandbox exposed it by accident, much later, as an EROFS crash loop.

The link is placed **after** the build: it points outside the candidate, and that is exactly what a
hermetic build must not read — and the binding is not part of the build; it turns an artifact into a
deployment. Every retained release carries the links it was prepared with, and a rollback to a
release made before this mechanism appeared does not require links.

Declarations nest: a managed application declares a log root inside a declared directory.
Binding goes from short paths to long ones, and a path that already resolves into the state root through
a parent's link is not touched — a second symlink would point the state root at itself.

The only case the link cannot absorb is content of the same name: the declaration
says "`data` is state", while the repository ships `data` as a real directory. Two
statements that cannot both be true, and the release refuses by name before activation.

### A reused candidate is bound again

`already-prepared` means "this release root is already built, and its inputs have not moved". Previously
it also meant "the tail of preparation is no longer executed". But the tail is not the build: it is the
binding, and it is derived from the declaration held by the runner that started it, that is, from the
executor's working tree, not from the candidate. So a repeat after fixing the declaration reused a
manifest derived from the declaration that was wrong; activation compared the current declaration with
this manifest, refused — and the only way out of the loop was deleting the release root by hand.

The binding (the state links and the materialization of the manifest with unit artifacts) is therefore
performed for a reused candidate as well. All its bytes are a pure function of the declaration and the
release sha, so a repeated derivation is either a no-op or a fix. The write stopped being an exclusive
creation: `O_EXCL` turned the second derivation into `EEXIST` and made a repeated binding impossible.
Replacement goes through a temporary file and a rename — a half-written manifest is evidence that
activation will read.
The links themselves are engine-owned untracked entries, on a par with the runtime manifest: they do not
count as consumer drift and do not require a line in `.gitignore` from the consumer.

### What the artifact is immutable with respect to

The section above says the bytes never change after sealing. It does not say what they are bytes
*of*, and the omission invites the wrong reading. Stated plainly:

- **Immutable with respect to the source.** A candidate at a SHA is built once and never rebuilt;
  activation switches a link and compiles nothing.
- **Immutable with respect to the declared inputs.** Every input the build received is enumerated —
  environment names, the bounds imposed, and the data snapshots pinned by digest — and the release
  identity is computed from them. An input that changes between planning and build stops the
  release; an input nobody declared never reaches the build at all.
- **Not immutable with respect to the place, unless the project says so.** By default the build runs
  on the target machine, in its environment, so bytes built on one node are not the bytes another
  node would produce.

`project.buildMode` names which of the two a project is, and a deployment may name a different one:
portability is not a property of source alone, since the same repository is built once and
transferred to a machine that only serves, and built in place on the machine that holds the data it
renders from.

**`build-in-place`** is the default, and a supported mode rather than a waiting room. The artifact is
valid only for the deployment it was built on, evidence covers those bytes and no others, a second
deployment of the same revision builds again and proves again, and release identity compares the
*code* without promising the bytes match. A build that must read a database to pre-render its pages
cannot be talked into portability, and it loses nothing the node offers by saying so — the same
reservations, the same observation, the same retirement. What it does not get is a claim about its
bytes, which is why the boundary is written down instead of implied. The verdict says
`bound-to-this-node`; it used to say `legacy`, which promised a removal nobody had planned.

Because a `build-in-place` build depends on this machine, hosted gate evidence does not cover it. A
transport run that gated the same revision elsewhere gated a *different* build, so the node runs the
gates on the candidate it is about to serve and records the hosted run as `witness` on the executed
evidence — kept as what it is, not promoted to authority. For an adopted portable artifact the
hosted evidence still stands, because the bytes that serve are provably the bytes that were checked.

**`portable-artifact`** removes the leak path rather than asking the project to avoid it. The opaque
environment file is not linked into the candidate at all, so the build reads declared names with
supplied values and nothing else; a value nobody handed over cannot reach the output. What is
handed over is then checked: an artifact containing a distinctive value of place is refused, and
the refusal names the input — `STATE_ROOT appears in dist/server.js`, not "this is not portable".
Short values are not scanned for, because a five-digit port appears in any bundle that does
arithmetic and finding one would prove nothing.

**What the verdict claims.** `no-undeclared-input`, and nothing wider. It never proved portability:
it proves that every input arrived declared and that no value of place left in the bytes.
Portability is a property a project either has and proves or honestly does not have, and the classes
that remain unbounded are printed next to the verdict rather than left to be assumed away.

### Build data — the third category

The border between code and values of place leaves out a third thing that is neither: **data read
during the build**. Pages pre-rendered from a database are the ordinary case. Such a build must see
the database, so it cannot run anywhere else, and moving the environment out does not help, because
the contents of a database are not a value of place. Without the category the program contradicted
itself — the gate demanded transferable bytes from a class of honest projects that physically could
not produce them.

`project.buildData` declares each body of data by `id`, what it `describes`, and the
`environmentName` the node hands the pinned snapshot under. The node materializes exactly those ids
in its build-data root; the build reads them by name and reaches nothing else. Refusals are by name
in both directions, the same shape the environment already has: `build-data-unsupplied` when a
declared body is absent, `build-data-undeclared` when the node holds a snapshot nobody asked for —
an artifact depending on bytes no declaration names is precisely what pinning exists to prevent —
and `build-data-digest-mismatch` when the data moved underneath a running release. The first two are
raised before the first build command, so the refusal arrives with the name of the input rather than
as a failed build wave.

A declaration that cannot be kept is refused where it is written: data may be declared only by a
`portable-artifact` build, and only together with the `network` bound. Without the network denied the
live source is still reachable and the pinned digest would name bytes the build was free to ignore —
decoration rather than a pin.

The digest joins the other declared inputs through `resolveBuildInputFingerprints`, so it enters
`release-identity/v1` with no new object: that identity is already `source × enumerated build inputs
− binding`, and a pinned snapshot is enumerated. Two releases naming the same digest were given the
same data, which is what makes the artifact reproducible.

There are exactly three legitimate answers to "the bytes depend on data", and a project declares
which one it is paying for rather than leaving a node to guess: **runtime-render** (the running
process reads the data, so the bytes do not depend on it), **declared-snapshot** (the pin above), and
**node-generated** (the node produces the content while bringing the deployment to the source). The
third needs no mechanism of its own — it is the release's existing content stage, the same kind of
step as applying a migration. Declaring it again under another name would give one step two
spellings, and two spellings of one step eventually disagree about ordering, locking and failure.

Two identities, deliberately separate. **Release identity** is `source × declared build inputs −
binding`, and platform, architecture and runtime version sit on the binding side so that two
architectures stay comparable at all. **Artifact identity** puts exactly those three back, because
they decide whether one node's bytes will run on another. `portable-artifact/v1` records the file
list with per-file digests; equal artifact identity plus equal content digest means two deployments hold
identical bytes, not merely identical code.

The receiving node runs a start check, not a build, and what it checks is written down so it cannot
grow back into one: every file present and hashing to its recorded digest, artifact identity
matching this node's platform and runtime, the declared entry point present, the process reaching
its readiness probe — and nothing installed, compiled, bundled or fetched.

**Preparing from an artifact.** Given `releaseArtifact`, `prepareRelease` adopts the declared
outputs instead of producing them: the manifest that travelled with the bytes is verified against
the bytes, and then — and only then — they are placed in the candidate. No gate wave and no build
wave runs, and no build cache is saved, because nothing built. That is not an optimisation. The
gates that matter are the ones that ran on the bytes which serve, and a second run here would be
checking a different build, which is exactly how evidence came to describe bytes nobody activates.

**The receipt is minted, not written.** Two claims need two objects: the manifest says *these are
the bytes*, and `artifact-gate-receipt/v1` says *these gates passed on the artifact with that
identity and on the files with that `contentDigest`*: the identity is the revision, its inputs and
the platform and does not commit to the bytes, so two builds of one revision share it, and the
receipt names both. Adoption compares both (`artifact-gate-receipt-foreign`,
`artifact-gate-receipt-content-mismatch`); a receipt from before it carried the digest is read but
not accepted for a new adoption (`artifact-gate-receipt-content-unbound`). The second is built from `ExecutedGateEvidence`, which only a run of the gates produces —
`packReleaseArtifact` refuses a value that was assembled rather than earned
(`artifact-gate-evidence-unsealed`). The evidence is also the one statement of what is packed:
the tree the gates ran in, the outputs of the plan they ran for and those outputs' digest when the
run ended. The packer takes all three from it, so another tree or another list cannot be named
beside it, and it refuses bytes that moved after the gates (`artifact-gate-evidence-outputs-changed`)
and a run without a plan (`artifact-gate-evidence-outputs-unbound`). Before that, the gate list arrived as `string[]` from whoever
was packing, so a caller could name gates it had never run and receive a file the receiving node
reads as proof.

The refusals are by name and none of them is recoverable by trying harder: `digest-mismatch`,
`file-missing`, `extra-file`, `path-escapes-root`, `symlink-in-artifact`,
`manifest-digest-mismatch`, `platform-mismatch`. The verification report records the adopted
artifact's identity and content digests, so a receipt answers which bytes served; a report with no
artifact means this candidate was built here, which is a different statement from "unknown".

**What travels.** `selectTransportChannel` reads the resolved build mode: a `build-in-place`
deployment ships `source.bundle` exactly as before, and a `portable-artifact` build with staged bytes
ships them.
The bytes ride *inside* the same transport directory as the runner and the plan, under
`release-artifact/`, and every one of their files is listed in the `checksums.sha256` the launcher
verifies before it does anything — so the artifact is not a second trust root. The launcher accepts
`--release-artifact` only when it names that directory, and forwards it to the runner as
`--release-artifact`, which is what sets `releaseArtifact` above. Staging a `build-in-place` artifact
is refused as `artifact-channel-requires-portable-build`: those bytes are valid only where they
were built, and shipping them would carry that deployment along with them.

**Build bounds.** A declared bound is imposed by denying the input, never by asking the build to
behave. The vocabulary is exactly what this program can deny — `environment` (declared names and
nothing else) and `network` (the build runs in a network namespace with no route out) — and a node
that cannot impose a declared bound refuses the release as `build-bound-refused` rather than
building anyway, because bytes whose evidence names a bound nobody held are indistinguishable
afterwards. A portable build that declares nothing gets `environment`, and its verdict prints the
network as unbounded for it: stated, not assumed in either direction. Clock, toolchain and the wider
filesystem are deliberately absent from the vocabulary — a project cannot declare a bound this
program would not keep — and stay named in `BUILD_UNBOUNDED`.

## Dependency waves

Gates declare `phase` and `dependsOn`; builds declare `dependsOn`. The planner expands transitive
prerequisites and produces deterministic topological waves. Unknown dependencies, cycles and phase
inversions fail before commands execute. Ready builds of one wave run in parallel, and a
downstream wave waits for the whole wave before it.

For gates a wave is where a gate is reported, not a barrier. A gate starts as soon as its own
`dependsOn` have passed, within the node's stage concurrency, so a gate of a later wave runs
beside an earlier wave that is still busy with something it does not depend on. Phases stay a
barrier: no `validate` gate starts before every `prepare` gate has passed. After a failure no gate
of a later wave starts and no gate that depends on the failed one; gates of the failed wave and of
earlier ones still run, so one run reports every failure of that wave, and the error names the
earliest failed wave. `wave.started` is emitted when the first gate of a wave starts and
`wave.finished` when its last one ends, so two waves can be open at once.

Probe selection also includes transitive `dependsOn` prerequisites. The deployment planner passes
`project.probes` automatically; a separate caller of `planComponentRelease` passes
`probeDefinitions: project.probes`. The probe closure does not select unrelated components or builds.
Engine admission rejects an incomplete explicitly passed selective plan before maintenance and the
database command.

Stage telemetry follows the same concurrency model. Every operator-mode `runStageCommand` invocation owns a UUID
span with its own stage snapshot, incomplete-line buffer, start/finish timestamps and exit code;
`command-start`, every `output` entry and `command-finish` carry that ID. Concurrent command
output therefore cannot share a buffer or close another operation's timing. A stage may finish
only after all spans opened inside it have closed.

Every completed stage of an operator-owned invocation also seals its exact contiguous byte range
inside that attempt's append-only JSONL. `ReleaseLogArtifactReference` binds invocation, attempt,
release SHA, stage, transition ordinal, byte offset/length, line count and SHA-256. The stage range
is flushed before the reference is added to attempt/lifecycle evidence; storage or redaction-source
failure becomes typed `capture-failed` evidence and never changes production status. Output is
redacted before serialization and dropped once the fixed 512 KiB stage budget would be exceeded;
structural start/finish/command entries remain, and `truncated/sourceBytes` say what happened.
A failing command after truncation attaches its own redacted stdout/stderr suffix to command-finish: up to 4 KiB per stream, with original diagnostic byte count and explicit truncation. Half the 512 KiB stage budget is reserved for verdicts and these tails. This bounded detail stays in the operator log artifact; safe public summaries and command timing metadata do not copy it. An artifact that exceeds its total structural budget returns typed capture-failed instead of claiming complete evidence.

Every persisted JSONL record fits within the reader's shared maximum slice — 64 KiB,
including UTF-8, JSON escaping, metadata and diagnostic. Output is split after redaction,
keeping the command ID, the stream and the order; `fragment` marks a continuation.
An incomplete secret stays in the stream carry even across an intermediate flush, and a full match
and a UTF-16 pair are not cut before redaction. A diagnostic tail starts on a whole UTF-8 boundary.
A structural text that is too long gets an explicit `[stage log text truncated]` and `fragment`;
the command/stage verdict stays single, and its identity, exit and diagnostic are kept.
The artifact reports `truncated` and the original volume, so shortened text is not counted as complete.
The reader keeps whole records and a typed `slice-too-small` for a smaller request; the maximum
page makes it possible to reach all retained verdicts in sequence.

The owner-bound `release-log-read` resolves a reference only from a retained lifecycle journal
cursor, derives the attempt log path from validated owner identity and reads the referenced range
with `O_NOFOLLOW`. Requests contain cursor, digest, attempt and bounded byte/line pagination only —
never a filesystem path, runtime root or command. It returns typed unknown, expired, corrupt,
oversized, digest-mismatch, identity-mismatch and cursor outcomes. Attempt logs and therefore these
detail artifacts share the existing 30-day retention. Logs remain detail evidence: lifecycle state
and terminal verdict come only from attempts and receipts.

The canonical success payload is strict `schemaVersion: 1`, `artifactType: "release-log"` JSON.
Artifact identity is flat and self-contained: `artifactId`, `sha256`, `lifecycleCursor`,
`invocationId`, `attemptId`, `sha`, `stage` and `transitionOrdinal`; range/retention metadata is
`byteOffset`, `byteLength`, `lineCount`, `sourceBytes`, `truncated`, `capturedAt` and
`retentionDays`; pagination returns `entries`, `returnedBytes` and `nextCursor`. Before reading,
the owner proves that reference invocation, attempt, SHA, stage and transition ordinal agree with
the retained event. Caller digest/attempt mismatch remains `unknown-reference`; contradictory
retained identity is `identity-mismatch`. The earlier unversioned CLI shape with `schema` plus a
nested `reference` was never the shared reader contract and is not emitted.

## A destructive migration is refused before the release pays for it

Production refuses a pending migration that matches the project's declared unsafe pattern
without a reviewed maintenance verdict. In strict compatibility mode it additionally refuses
every pending migration without an exact-byte compatibility verdict, including pattern-clean SQL.
That refusal is right and it stays: only production knows what is still pending, and only there
can a verdict be checked against the exact reviewed bytes.

What moved is the moment. The same refusal is now reached immediately after the source is
synchronised on the host — before prepare and before a single gate runs — because the part
that decides it needs no database: the SQL and the verdicts both live in the repository.
Publication to origin happens earlier still, in the operator's orchestration, and is not
affected. A
consumer paid the difference once: 200 seconds of prepare and a full gate wave on the
production host, a refusal two seconds into `migrate`, then the same 200 seconds again on
the re-run.

The window is what this release introduces — migrations added, copied, renamed or edited
between the release currently running and the one being released, read out of the mirror
with `git diff` and `git show`, without a worktree. A sealed plan with no database impact is
skipped exactly as the migrate stage skips it, so a component release is never refused for a
migration it would not apply. When the running release is unnameable here — a rewritten or
pruned history — the scan says so and defers; it never reports a clean window it could not
compute. Judging every migration instead would demand a retroactive
verdict for every destructive migration a project ever applied: measured across three
consumers, 23 of them. That is archaeology, not safety.

The early check asks one question — is this migration destructive and unreviewed — and
leaves byte-exactness to production deliberately: captured command output is trimmed, so
hashing it here would refuse every correct verdict whose file ends in a newline. One rule,
two places, each asking what it can answer exactly.

## A host capability is prepared before it is judged

Some of what a release needs lives outside its root and is versioned from inside it: the browser a
Chromium probe launches sits in the host's cache, and its revision is the one the candidate's
`playwright` package names. A requirement that only checks such a capability turns every upgrade
of that package into a refusal on every host, and the three places a project could install it
from are each wrong. The install command does not run for a candidate restored from the prepare
cache or retained. The project's preflight command runs beside the host requirements, so an
install there races the check. A gate of the project does not run on the host that will serve.

So the requirement owns it: `ReleaseHostRequirement.prepare(context)` brings the capability onto
the host and returns only once it is there. The engine calls it on every route that prepares,
seals or activates a release (`prepareHostRequirements` in `engine/candidate.ts`), one requirement
after another, before the checks and the project's preflight start side by side:

| route | where the preparation runs |
|---|---|
| `auto`, `bootstrap`, `rehearse` | stage `preflight`, before the checks and `commands.preflight` |
| `auto`, `bootstrap` that change the database or the content before the build | stage `prepare`, with the sources, and again in `preflight` |
| `deploy` | stage `candidate`, before the rehearsed boundary is compared |
| `rehearse` of a retained candidate | stage `prepare`, before the boundary it is judged against is asked |
| `rollback` | stage `verify`, once the retained release serves |

The second row is why the preparation is not simply part of the preflight. A project whose builds
read the database migrates before it builds (`ordering: 'migrate-before-build'` with a database
impact or a database gate in the plan), and a plan with content actions changes the content
before the build; the preflight of both comes after. A host that cannot hold the capability would
learn it with the migration already applied. Prepared with the sources, that release is refused at
`prepare` with the database untouched.

A rollback is the urgent route, so nothing is asked of the host before the switch. Once the
retained release serves, what its probes need is prepared, and a preparation that fails is said
and does not undo the rollback: the verification that follows judges the host. An owner who
removed a revision from the cache therefore gets it back from the rollback that needs it, where
the host can still fetch it.

A verification of the release that already serves (`verify`, the closing verification of a run,
database maintenance recovery) runs `check` alone, so reading a release never installs anything.
`rehearse` of a candidate that does not exist yet asks no requirement before the candidate is
prepared: a check may run a program from the candidate's dependencies, and there is no boundary
to compare where no sealed candidate stands.

The Chromium probe's preparation launches the browser first and installs only when the launch
fails, with the candidate's own Playwright command line (`install chromium --only-shell`, 300 s),
so a host that holds the browser runs no installer. A launch that still finds no executable
after the installer ran means the cache marks the revision installed without its browser, which
the installer skips, so that one revision is installed again (`--force`); a launch that fails
for any other reason is not answered with a second download. The installer removes every browser
that no installation known to it still uses, and it knows an installation only once that
installation ran it; a release whose browser was already on the host never did, so the release
that serves and the ones a rollback returns to can be strangers to it, and that removal is
switched off for the command (`PLAYWRIGHT_SKIP_BROWSER_GC`). The download goes to a directory of
its own, removed afterwards, because an installer stopped at its bound leaves the part it fetched.
Launch and installer both read the environment of the release process, not the project's
environment file. The price is that a release never removes an old revision
from the host's cache: a cache several projects share has no owner inside one project's release.
The revisions still needed are the ones named by the Playwright of the serving release and of
every release a project on the host retains for rollback.

## The node is asked its runtime before anything is published

The runtime is the one capability a release does not prepare. The Bun a project declares
(`packageManager: "bun@<version>"`) runs the node's launcher, its runner, every stage and the
processes it serves, so replacing it under a node is the operator's change, not one release's.
What a release can do is learn early. The node's own preflight asks `bun --version`
(`runtime-current`), but only once the commit is on origin and the candidate is on its way. A
project that raised `packageManager` before the node's Bun was upgraded learned it there, after
paying for publication.

So the release asks the node first, with the question the runtime adapter declares
(`ReleaseRuntimeAdapter.node`: the command, the version the commit declares and the remediation).
`assertTargetRuntime` (`transports/target-runtime.ts`) asks over ssh, in the non-interactive
shell the launcher runs in, or on this machine for a `local` release. It reads the declaration
from the commit being released, not from the working tree. A different answer, or none, is
`release-node-runtime-drift`: it names the node, both versions and the commit, and says nothing
was published or sent.

| route | where the node is asked |
|---|---|
| `deploy` (`direct`, `dispatched`, `local`) | after the plan, before the origin probe, publication and staging |
| `prewarm` | after the plan, before the origin probe and staging |
| `prepare` of a product release (`direct`, `local`) | at naming, before the version, commit or tag is written |

`actions` dispatches from a machine that does not reach the node; the dispatched run asks it.

## Moving a deployment off PM2

When a `systemd` release replaces a retained serving manifest that still declares legacy PM2 targets,
activation hands the application over from PM2 (`engine/stages/supervisor-handoff.ts`,
`stopPredecessorPm2Processes`, driven by `engine/stages/activation-supervisor.ts`). It reads the serving
manifest loosely and stops only the declared legacy PM2 process names (`pm2 stop`), leaving them in PM2
and its dump. It then takes back the Wire services the PM2 release published on its release sockets
(`engine/stages/supervisor-handoff-wire.ts`): a release socket lies under the deployment's
`<stateRoot>/runtime/wire`, a unit's socket does not, and a unit's declaration replaces only a binding on
its own socket, so without this the first systemd release of an application that serves a service is
refused by its own unit (`wire-service-binding-changed`). Only bindings under this deployment's
`runtime/wire` are taken, each fenced by its exact socket and endpoint, and their descriptors are kept.

Once the target supervisor has started the release, PM2 forgets the predecessor: `pm2 delete`, and
`pm2 save --force` with `PM2_HOME` (`0700`) and dump files (`0600`) closed around it. A refusal there does
not undo a started release; it is said with the command that finishes the handoff. When the target does
not start, the handoff gives the application back: `pm2 start` for the stopped processes, then each
taken-back service is published again on its PM2 release socket, fenced to that socket so a service
someone else published stays theirs. Each step is a line of the release output (`↺` when given back,
`✗` with the command when not).

The handoff skips cleanly whenever no legacy PM2 targets exist or `pm2` is not installed on the host. A
process PM2 no longer knows is treated as already stopped. Because moving off PM2 interrupts service, a
`zero-downtime` activation refuses it (`supervisor-handoff-refused`) before any process changes, and a
live `pm2` error before the target starts refuses with `supervisor-handoff-stop-refused`. Rolling back
into a retained legacy PM2 manifest fails closed before mutation with `runtime-target-kind-unsupported`.

## A rollback returns to the release it left

Automatic recovery and `deploy --rollback` activate a retained release while the engine holds the
candidate's declaration. Two things in that declaration describe the candidate, not the release
being restored, and both are taken from the retained release instead:

- **The unit and its journal.** The unit installed is the retained release's own artifact, its
  digest proved by the retained binding. Its journal namespace is read from that unit file, and a
  namespace it names needs that release's journal policy artifact; the declaration's policy digest
  is compared only when the declaration renders exactly this unit (`adapters/systemd.ts`,
  `installUnit`). Rendered from a candidate that moved to a managed journal, the rollback demanded
  a policy the retained release never had and refused with the service down.
- **The probes.** A rollback runs only the candidate probes whose ids the retained runtime manifest
  declares for its targets, with their dependencies (`engine/stages/rollback-probes.ts`). A
  candidate probe expecting a renamed application id otherwise failed every rollback to the
  release before the rename. A retained release without a readable manifest keeps every probe.

Process stability, the process binding environment (with the pre-managed release allowance) and
runtime error signals are checked as before.

`devkit rollback` (and `devkit rollback --local`) is led by the runner this invocation builds with the
node's current DevKit, the same way automatic recovery is led by the candidate's runner: after the
node's `manual-rollback prepare`, that runner runs `rollback --sha <target> --expected-current
<serving>` under the deployment lock, and `finish` records the attempt it left
(`transports/rollback.ts`, `cli/rollback.ts`). The runner the target retained is not started. It was
frozen at its release, and the records it would read were written by whichever DevKit released
since: the serving release's `processActivationIntent` and its runtime generations. A runner two
generations older refused one of them by a field it did not know (`unrecognized_keys:
launcherSha256`) and left the service down. A retained runner still marks a release that once
activated, so `devkit releases` and the rollback keep refusing a target without one
(`rollback-target-runner-missing`).

That runner carries the declaration the operator has now, and so does the fresh verification
`finish` runs under the operator's attempt. The activation therefore runs with
`--public-verification deferred`: it proves that the restored processes serve, and leaves the
public probes to that verification. A probe runs once, and never before the attempt the operator
watches and can cancel exists. The engine refuses `deferred` for anything but a rollback.

When a release has no prior serving generation (`previousSha === null`, `activatedAt === null`, an
active `processActivationIntent` with empty `previousBindings`, and no foreign `before` process
snapshots), an activation failure leaves no predecessor to roll back to. Under automatic recovery
with no database mutation (`databaseEvidence.strategy !== 'maintenance'`), once `currentSwitch ===
'completed'` or `candidateStart === 'observed'`, `recoverInitialRelease` stops units proved to
belong to that generation, restores any `routeCheckpoints`, unlinks `current`, and clears
`processActivationIntent` (failing closed without stopping any unit if a live unit cannot be proved
to belong to that generation). If the unsettled initial marker remains on disk (for example under
`manual` recovery after initial database migrations, or after a crash), serving-composition reads
treat it as having no settled release, and the next `auto` or `bootstrap` release (once maintenance
admission passes, without `deploymentInstall` or a pinned `servingComposition`) unwinds it at the
end of `admitRelease` (`clearUnsettledInitialRelease`, running under the caller's deployment lock);
if `recoverInitialRelease` returns `false` (for example, a foreign unit is running or the
supervisor provides no `recoverInitial`), `clearUnsettledInitialRelease` throws
`ServingCompositionRefusal('serving-composition-unsettled')` and leaves `current` untouched. An
unsettled intent on an established release (`previousSha !== null`, `activatedAt !== null`,
non-empty `previousBindings`, or foreign live snapshots) still refuses with
`serving-composition-unsettled` as a structured refusal without a script stack trace; inspect with
`devkit releases`, restore the predecessor with `devkit rollback`, or settle a healthy live release
with the node runner's `recover-unsettled-activation` operator command.

## Activation operations are not service downtime

The `activate` stage measures control-plane work. It does not continuously observe public
readiness and therefore cannot claim downtime. `ReleaseCommandResult.serviceAvailability` says
`not-measured`, names the selected target-binding strategy and carries the measured interruption
window when the strategy permits one. Human output reports that policy and either the window or
that downtime was not measured. A service-availability claim still requires an external
continuous HTTP observer spanning activation; stage duration or an unattributed orchestration
interval is not a substitute.

The stage is not one act. Its operations are recorded individually in
`processActivation.operations`, carried in `ReleaseCommandResult.activationOperations`,
printed as the `activate-ops` line and tabled by the watcher.

For `createSystemdSupervisor`, every planned process receives a typed decision (`reconcile`,
`reload`, or `skip`) comparing the observed live unit binding against the target immutable release.
A new immutable release changes `WorkingDirectory` and `DEVKIT_RELEASE_*` bindings, so changed units
are written first together with their binding environment files, followed by one shared
`systemctl daemon-reload`, wave-ordered stop/start (or `devkit-switch` dual-slot standby handoff /
`singleInstance` pause), and exact `/proc/<MainPID>` + `systemctl show` readback. Unselected
unchanged processes receive `skip` and keep their live PID, monotonic start clock, and bindings.
Stop latency is bounded by each unit's declared `TimeoutStopSec` (`shutdown` budget / `stopTimeoutMs`):
an application that drains promptly on `SIGTERM` releases its window quickly rather than waiting out
its full timeout. Their operation sum sits slightly under the stage duration, and the remainder is
control-plane bookkeeping, never inferred user impact.

For target-binding handoffs through `devkit-switch`, `processActivation.interruptionMs` is `null`
rather than a hardcoded constant: actual user-visible downtime is measured externally by
`availabilityMeasurement`.

Probes use the same deterministic DAG within their pre-activation or post-activation phase.
Independent probes execute concurrently by wave; cross-phase, unknown and cyclic dependencies
fail closed.

The terminal boundary returns that same authoritative `ReleaseCommandResult` to the caller.
Its `processActivation` field is the verified matrix — selected process ids, actual actions,
decisions and before/after bindings — and the verified lifecycle receipt persists the identical
evidence. Successful current activations additionally carry `activation-set/v1`: the logical
release SHA plus the complete exact binding matrix under one canonical digest. Object insertion
order cannot change the identity, while any process SHA, root, output, environment or supervisor
definition change does. Historical schema-v1 activation evidence remains readable but cannot claim
an activation-set identity.

Suite promotion runs `bun run test:conformance`. The command captures one
content-bound lifecycle evidence object, proves exact application restart and resident-reader
binary restart, and emits one terminal `mixed-generation-conformance/v1` receipt whose digest
covers every leg. It does not infer a verdict from unrelated log files.

A release declaration may also export `deployObserver: { terminal }` beside `afterVerifiedDeploy`.
`terminal(result, transition)` is called exactly
once for success, no-op, rollback or typed failure with the invocation identity already sealed;
observer failure is reported to stderr (and recorded in `observers.hook` on direct runs) and cannot
change the release verdict. This is an outbox attachment point, not a second orchestration pipeline.

Release intent is a separate, versioned evidence contract rather than prose inferred from a commit
subject. The operator may supply one bounded declaration; transport seals its canonical digest and
production reads it only from the checksummed artifact. Purpose has an explicit absent state.
Work-item links distinguish a declared list, a proven empty list and missing evidence. A work item
is identified by stable project/repository/work-item ids plus an immutable snapshot; its relative
locator is navigation and may change with backlog lifecycle.

The current declaration also carries producer-authored work-item transitions for one named release
epoch. The epoch is bounded by predecessor/current `release-identity/v1` values and wall-clock
limits; repeated SHAs therefore remain distinguishable when declared build inputs differ. Evidence
is `unknown`, `incomplete` with a typed reason, or `complete`. Only complete evidence with an empty
event list means zero created/resolved transitions. Every event has a canonical identity, timestamp,
stable work-item key, immutable snapshot and provenance; locator changes do not change event
identity. Duplicate, unordered and out-of-interval events fail validation.

An attempt binds that declaration to exact invocation, attempt, source SHA and candidate digest as
`intended`. A verified receipt changes only the relation to `delivered`, and its opaque receipt
digest is the replay proof carried by `release.verified/v4`. Task resolution, commit time and
neighboring verification timestamps never imply delivery. Releasing one SHA twice produces two
bindings because invocation and attempt identity differ.

Activation chronology is evidence, not arithmetic. `activatedAt` means activation completion.
Zero-downtime adapters record the observed candidate/final traffic switches and the stop timestamp
for every previous process; unobservable boundaries remain `null`. Partial timelines survive a
failed activation in its lifecycle attempt, so a failure after a switch cannot be projected as an
attempt that changed nothing.

Retry is opt-in and typed. A probe declares a monotonic backoff schedule and one bounded budget.
Transport failures remain retryable. A JSON readiness probe may additionally declare exact
temporary HTTP statuses together with that schedule; only those statuses become
`transient-readiness`, and a bounded `Retry-After` can lengthen a scheduled delay only while the
same budget still permits it. Undeclared statuses, wrong JSON fields and release identity mismatch
terminate immediately. Receipts record every attempt's duration, classification and response status
with a sanitized generic reason, never a tokenized URL, response body or credential. A failed
terminal attempt retains the same evidence even when rollback and cleanup follow.

The kind of a failed attempt is the class of what the probe threw. One loop runs every probe
(`engine/stages/probe-attempts.ts`): a `ReleaseProbeFailure` of kind `transient-transport` or
`transient-readiness` is tried again while an attempt and its scheduled delay remain inside the
budget, and every other thrown value — a `semantic` failure, a plain `Error`, another class with
the same name and fields — ends the probe as it stands. A project's own `verify` therefore speaks
to the engine through the same class the built-in probes use, exported from `stitchdevkit/release`
with a factory per kind it may report: `transientTransportFailure`, `transientReadinessFailure`,
`semanticProbeFailure`. Its runner is one bundle, so the class the probe imported by the package's
name and the class the engine compares against are one definition; a path into the installed
package is never needed to reach it.

One request of a JSON probe exists once (`probes/http-response.ts`). `readProbeJson` makes it
and classifies how it failed: a request that did not complete and a body cut short are
`transient-transport`, a declared temporary status is `transient-readiness` with its
`Retry-After`, any other status, a body that is not JSON by its content type and JSON that does
not parse are `semantic`. `createJsonProbe` reads through it and then asserts fields; a project
whose checks no declaration expresses — several fields of one answer judged against each other —
calls it from its own `verify` and reports a wrong value with `semanticProbeFailure`.

`createHttpProbe` optionally asserts content, not only the status code: `bodyIncludes`
(every fragment must appear in the body) and `expectedHeaders` (each expectation must be a
substring of the received value, matched case-insensitively, because real headers are
directive lists such as `no-store, max-age=0`). A failure names the missing fragment and
prints a whitespace-collapsed excerpt of what arrived instead. Both fields are additive — a
probe declaring neither behaves exactly as before, and `createJsonProbe` keeps its own job
for JSON payloads. Until this existed, a project serving HTML could prove that *something*
answered with the expected status but not that the answer was its own page, so that evidence
lived in a repository test: a claim about configuration rather than about the running server. Verification separately measures database readiness, output integrity, process stability,
probe waves and runtime logs without removing the independent fresh-process pass.

Runtime logs are judged over an explicit window, recorded as `logWindow` in the verification
report. A release — including its independent fresh pass — measures from the activation baseline,
so every matching line after this release took over is evidence about this release. A standalone
`verify` takes its own baseline when it starts and judges only the span it observed, because the
active release may have been running for days: measuring that span would report every error a
public service accumulated since its last deploy and call it a release failure. Both windows stay
fail-closed; they differ only in what they are evidence about.

## Prepare and database impact

Consumers may declare one digest-bound prepare cache for dependency/generated boundaries. Its key
includes Bun/runtime identity, runner digest, install/generate commands, the exact restored output
boundary and configured input bytes. The engine measures install/generate separately from cache publication and skips publication
when cold preparation is below the declared minimum. Cache output hashes are verified before an
eligible restore, publication is one atomic directory rename, and a measured restore that is not
faster than cold preparation disables the entry before later hash/copy work.

Component graph `databaseInputs` is sealed into `plan.databaseImpact`. Only an exact known-path
classification may emit `skipped-no-impact`; database schema, migrations, generator/lock inputs or
unknown paths always execute preflight and migration safety.

Final verify checks migration readiness only when a database impact is selected; for
`databaseImpact=false` the capability honestly gets `not-checked`. Activation keeps the full
`activationPlan` beside the process evidence. Standalone verify uses this plan and checks
its digest against `processActivation.planDigest` before touching the database. A mismatch is rejected;
historical metadata without a saved plan keeps the strict DB check. An explicit code
rollback still uses a separate `databaseMode=not-checked`. The checks of processes,
output integrity, probes and logs remain mandatory in their existing scope.

The output contract of ordinary verification belongs to the activated generation: the saved
`activationPlan.processOutputs` is checked against its `planDigest`, and without a plan the inventory is
taken from the retained `runtimeGenerations`. Every binding is checked against the declaration in its own
immutable root: SHA/root/state root/process name, generation digest and the full set of outputs.
Hashing uses the runtime-state exclusions of the same retained generation; a new declaration
changes neither the old output paths nor the excluded bytes. The same reader checks the retained
activation before GC. Operator acknowledgement uses this ordinary path without rewriting the
predecessor metadata and without disabling process stability, output integrity or probes.

Mutable build dependencies are explicit `buildInputs`. Each provider owns components and returns
only a canonical secret-free SHA-256 fingerprint. Selected fingerprints are sealed into the plan,
candidate metadata, cache key, rehearsal receipt and lifecycle evidence; they are checked around
build, reuse and immediately before activation. A stale unbound candidate is rebuilt. An active,
retained or process-bound root stays immutable and drift requires a new forward release. Consumers
without providers keep the source-only identity contract.

### One environment, assembled once

Every stage takes its binding from `releaseBindingFor(options)`: revision, release root, state root,
the ports the node issued and the database it issued. Every issued field is optional by design, so
a stage that assembled the object itself and left one out would look exactly like a stage that had
none to pass; `packages/sdk/release/test/release-binding-is-the-only-way.test.ts` keeps the assembly
in one place and names the two callers that legitimately predate a binding: publisher-side planning
and the local check. What a supervisor is told about a release is assembled the same way, once
(`releaseProcessContextFor`, `engine/release-process-context.ts`), and the same test refuses a
binding or a process context that hands the issued database on from anywhere else.

Two environments are built from it (`engine/release-binding.ts`):

- `releaseEnvironmentFor(options)` — the binding alone. Build, its fingerprints and the source,
  artifact and database gates run with it; the private runtime file never reaches them, and a
  portable build is further limited to its declared names. Gates may still inherit the runner's
  ambient environment: this boundary excludes the private file's values, not every ambient one.
- `runtimeEnvironmentFor(options, privateEnvironment)` — the private runtime file under the binding,
  so an issued database or port replaces the file's. Every runtime command and capability runs with
  it: host requirements, the preflight command, database planning, inspection and safety, the
  maintenance window, the restore point (with its own `DEVKIT_RESTORE_POINT` over it), the migration,
  `inspectSeed` and the seed, content, and every probe phase — pre-activation, post-activation and
  public. A candidate needs no `.env` link for any of them.

A database adapter receives `ReleaseDatabaseInspectionContext` (`databaseInspectionContextFor`): the
release root and the runtime environment from the same binding, so inspecting migrations and judging
their safety reach the database the deployment was issued. Contexts and environments are frozen; a
callback that tries to replace them changes nothing the next mutation reads.

### The private runtime file is read once per operation

`readPrivateRuntimeEnvironment` (`engine/env.ts`) is its one reader for runtime work. It refuses a
file that is not a regular file with mode `0600`, and a file that sets a name the engine writes into a
process itself (`ENGINE_RESERVED_ENVIRONMENT_NAMES`: the application activation context). Only the
redaction of a release log reads the file's values without judging it, because a log must hide
whatever the file holds.

A release run reads it once, in its first runtime stage. A stage that does runtime work is run by
`runRuntimeStage` (`engine/run/runtime-admission.ts`), which hands the snapshot to the stage's action
and is the only way a stage comes by one. Every route's first stage after `sync` is such a stage, so
the read precedes host preparation, the build, content, a migration, a seed and an activation alike;
`prewarm` runs no runtime stage and reads nothing. The value lives in
`ReleaseRunContext.privateEnvironment` and no stage reads the file again, so a preflight command or a
capability that rewrites the file moves nothing that follows it in the run. A `rehearse` and the
`deploy` that promotes it are two runs and read the file twice; the transition the rehearsal sealed
is held to the deploy's own inspection by its pending-migration fingerprint. A recovery, an operator
recovery, a preview and a verification of what serves are operations of their own and each reads the
file once at its start.

That first stage also asks the supervisor (`assertActivatable`) what its activation would refuse,
before a build is spent or anything moves — including `devkit-switch` availability, route binding,
and pause-ceiling preflight checks when the node declares a traffic switch. While an open maintenance
window holds the stop of its processes under its own quiescence proof, the release stops nothing
itself and nothing is judged here.

### How a supervised process receives the private file

Systemd loads the `0600` project environment file and the `0600` per-process binding environment file
(`state/runtime/systemd/<encoded-process-name>.environment`) by reference via `EnvironmentFile=`,
reading both as root before dropping privileges to the unit's declared `User=` and `Group=`.
Because `EnvironmentFile=` is read on every unit start, an operator update to the project's private
environment file takes effect on the next start or release. The engine reads the private file once at
operation entry (`PrivateRuntimeEnvironment`) for required-name validation and undeclared-environment
checks; generation identities, process snapshots, and release evidence record declared binding names
only, never secret values.

Within a unit the sources are ordered so the node's values are the ones a process keeps. The unit
lists `EnvironmentFile=` for the project's private file, then `EnvironmentFile=` for the binding file,
then its `Environment=` lines. `man systemd.exec` says files override `Environment=` and a later file
overrides an earlier one, and a native test reads that from a real systemd
(`systemd-reads-the-private-file-as-the-application-native.test.ts`). So the port the node issued,
written into the binding file, wins over a `PORT` the private file sets.

A name the engine sets only by `Environment=` would lose to the file. A scheduled role's
`DEVKIT_RELEASE_*` names and the traffic switch's address are such names. The private file may not
set any of them: `ENGINE_RESERVED_ENVIRONMENT_NAMES` (`contract/deployment-environment-names.ts`) lists
the activation context, the `DEVKIT_RELEASE_*` names and `DEVKIT_TRAFFIC_SWITCH_ADDRESS`, and every
reader of the file refuses them by name.

### The private file's grammar

The private file is read the way the application reads it: `readEnvFile(path, { required: true })`
and `parseEnvFileText(text, { source })` of `stitchkit/env/file`
(`engine/environment-file-reading.ts`), which accept only lines that Bun, Node and `dotenv` read
alike. Every reader of the file in the engine uses it:

- the release's admission;
- `devkit env` and `devkit setup --env-file`;
- an install's environment payload;
- launchd's plist rendering.

A line the grammar refuses is refused before anything moves, naming the file and the line and never
the line's text. For example, `PASSWORD=ab#cd` is refused as `line 2: quote a value that contains #`.

A payload that is not a file yet is parsed in memory through `parseEnvFileText` after the 256 KiB
bound and strict UTF-8 decoding (`readEnvironmentText`), with no temporary file written to disk.
DevKit has no `dotenv` runtime
dependency: release-log redaction reads the file with its own linear-time tolerant extractor
(`readEnvironmentFileValues` in `engine/env.ts`), using lossy UTF-8 decoding, skipping malformed
lines, keeping duplicate keys, emitting both pre-`#` and inline-`#` values when `#` is not preceded
by horizontal whitespace, and emitting unique newline-only, fully unescaped, and raw double-quoted
variants (plus raw and unescaped quote escapes for single/backtick quotes, and the unquoted line
when trailing text follows a same-line closing quote).

### systemd reads the same file by another grammar

A unit hands the file to systemd, and systemd's grammar differs from the application's. A native
probe of systemd 259 shows these differences:

- a backslash in a bare value is an escape (`a\b` reaches the process as `ab`);
- `# note` after a value stays part of it;
- `\n` in double quotes stays two characters;
- `export NAME=` is not an assignment.

Each of these lines is accepted by `stitchkit/env/file` and read otherwise there.

Decision (agent, 2026-12-17): keep `EnvironmentFile=` and check that systemd reads every accepted file
the same way, rather than take the file away from systemd. Taking it away would mean that a process
that loads no `.env` itself (any non-StitchKit program, a scheduled role, a dev stand) loses its
values.

The check asks systemd itself rather than keeping a copy of its grammar. Before a release that
switches (`auto`, `deploy`, `bootstrap`, `rehearse`), a supervisor that offers `readEnvironmentFile`
is asked how it reads the file. The systemd host driver answers with a transient
`systemd-run --pipe -p EnvironmentFile=<file> -p DynamicUser=yes -p PrivateNetwork=yes env -0`. The
admission compares that reading with the application's by name
(`engine/private-environment-admission.ts`). A difference is refused as
`environment-file-read-differently: <file>: NAMES …; write the value in single quotes`. Single quotes
are read verbatim by both grammars.

A rollback is not held by the check. `devkit env set` writes only forms both grammars read alike:

- a bare value of safe characters;
- a single-quoted value when the value has no `'` and does not end in `\`;
- a double-quoted value when the value has neither `"` nor `\`.

The command refuses any other value by name (`env-value-unrepresentable`), and it reads back every
file it writes.

### The variables a project declares

A project with a declaration (`project.json`, `stitchkit/declaration`) has one list of its variables:
`env.variables`, with each variable's name, shape, whether it is required, an enum's members, and
(in schema version 2) whether it is `secret`. Schema version 1 is also accepted during the
one-release migration window; its `secrecy` stays `undefined` rather than defaulting to `false`.

Before a release that switches, the admission reads `project.json` at the released commit from the
node's repository. It then refuses with `environment-declaration-unmet: <file> against project.json
at <sha>: …` for:

- a required variable that is absent, or empty (`stitchkit/env` reads an empty value as unset);
- a value that does not have its shape:
  - integer: `z.coerce.number().int()`
  - number: `z.coerce.number()`
  - boolean: `z.stringbool()`
  - url: `z.url()`
  - enum: one of its members
  - string: any value;
- a name `environmentNames.required` (or `app.env.secret`) requires that the declaration does not
  declare.

Each refusal names the variable, never the value. `devkit env diff` and `devkit setup` read the same
list from the checkout.

The names the deployment supplies itself are never asked of the file, and they are listed in one
place (`deploymentSuppliedEnvironmentNames`):

- the engine's reserved names;
- the ports the node issues (`environmentNames.ports`, each process's `portEnv`);
- state roots and paths;
- a process's own `environment`;
- the listener variables of the declaration's roles;
- the database names, but only when the node issued this deployment a database (`nodeIssuedDatabase`).
  Otherwise the deployment keeps the database its private file points at.

When `project.json` at the released commit is present, stage-log redaction
(`engine/stage-log-redaction.ts`, `engine/run/stage-runner.ts`) uses `env.variables[].secret` as
the authoritative per-variable decision for declared names (`true` redacts regardless of name,
`false` does not redact by name). Value-shape redaction (URL credentials and known token prefixes)
still runs for every value, and undeclared names keep the heuristic fallback. Projects without
`project.json` keep `environmentNames.required` / `app.env.secret` and name heuristics; an
unreadable or invalid `project.json` (including retired schema version 1) causes stage-log creation
to fail closed (`redaction-source-unavailable`).

`devkit doctor` holds `.env.example` to the declaration (`env-example`, blocking). The example has to
name exactly the declared variables, and it is read by the same grammar.

## Process identity

`systemd` receives only planned processes. `reconcile` binds cwd, executable, unit file, and release
environment to the target immutable root. `skip` means no activation or rollback mutation. Persisted
before/after snapshots and bindings protect PID/restart/start-time and output invariants for
unselected processes. Every current snapshot carries a typed start clock: systemd publishes monotonic
microseconds together with the exact Linux boot id.
The legacy numeric `startedAt` remains byte-compatible and must equal the typed value. A historical
snapshot without clock metadata is `unknown/undeclared-clock-domain`; missing systemd timestamps
and missing boot identity are distinct unknown outcomes. Readers never infer units from magnitude,
and monotonic values from different boots never prove the same process instance. Cleanup retains
every root referenced by active or unresolved process evidence. It
reads the active release through a minimal typed retention projection: identity and process
evidence stay strict, while fields used only by newer candidate verification are outside this
boundary. Metadata produced by an earlier suite therefore cannot mask the primary failure of a
new rollout, and full current metadata remains mandatory wherever a candidate is prepared,
sealed, activated or verified.

For reporting, a systemd before snapshot may also carry `epochStart`: a measured native
`ExecMainStartTimestamp`, confirmed by a second read of the same PID and both start clocks.
This optional parent field does not replace the monotonic process identity. The public
`processSnapshotEpochStartMs` reader accepts a typed Unix start or this measured anchor for an
online process; an old monotonic snapshot without it stays unknown. Reports keep their normal
stage-time and process-state guards and never reconstruct historical uptime from a later release.
Epoch resource windows independently reuse the host-apps systemd observer and host boot clock,
refusing a replaced process or unavailable clock instead of reporting an invented zero.

An explicit rollback of a retained selective generation derives its process scope from that
generation's immutable activation evidence. Selected processes restore the recorded exact
SHA/root/output digest/environment/supervisor definition; a missing or changed selected output is
refused before supervisor or traffic mutation. Unselected processes keep the currently observed
binding and instance, which must equal the retained generation's mixed binding evidence. A caller
may narrow automatic recovery explicitly, but omission never expands a selective generation into a
full rollback or invents outputs that were deliberately not copied.

The built-in systemd supervisor owns a static one-to-one `process -> .service unit` map. It
inspects `LoadState`, `ActiveState`, `SubState`, `MainPID`, `NRestarts` and start monotonic time via
`systemctl show`; human-formatted status is never parsed. Before one selected unit is restarted,
the adapter atomically writes the exact release/state environment to
`state/runtime/systemd/<encoded-process-name>.environment`. The consumer-owned unit loads that
file and launches from `DEVKIT_RELEASE_ROOT`. Success additionally reads `/proc/<MainPID>` and
proves the actual SHA/root environment, cwd and declared executable either as the kernel binary or
an absolute process argument (for interpreted Bun/Node entries). `inactive`, `activating`, `failed` and
`unknown` are not healthy.

An opt-in `boot` binding moves the declared unit itself into this same release transaction. Prepare
renders a deterministic `.release/systemd/<unit>` with exact release cwd/executable, fixed non-shell
launcher/argv, project plus release environment bindings, service account, resource limits, logs
and hardening. Its SHA-256 is derived into `operator.boot`; activation refuses missing/tampered
bytes, atomically replaces only `/etc/systemd/system/<declared-unit>`, reloads systemd, enables and
restarts that unit. A partial mutation restores previous unit bytes, enable state and process
bindings in reverse order; ambiguous recovery produces unknown evidence. No wildcard, `--all`,
caller-selected destination or unrelated-unit operation exists. Binding without `boot` preserves
the legacy host-provisioned unit behavior; Linux account creation remains provisioning.

Unit bytes are directive-aware rather than shell-quoted generically. `WorkingDirectory`,
`EnvironmentFile`, writable paths and append-log paths use absolute-path grammar with deterministic
systemd byte escaping; `ExecStart` uses argv grammar; descriptions and environment assignments use
their own scalar grammar. During candidate sealing and rehearsed-candidate validation the engine
checks the exact SHA-256-bound artifacts with the fixed host `systemd-analyze verify` command.
Fatal parser diagnostics stop the candidate before `/etc/systemd/system`, daemon reload, enable or
restart mutation. External availability warnings do not masquerade as syntax errors and remain the
responsibility of existing executable and environment host requirements.

### The name of a service in `ps`

Linux names a process after the file it was started from, so a unit that starts Bun or Node directly is
one more `bun` in `ps` and `top`. A sealed release therefore holds a link with the name of the service
beside its units, and the unit starts the runtime through it:

```ini
ExecStart=@"<release>/.release/systemd/process-names/example-api" "<runtime>/bun" "src/server.ts"
```

- The kernel shows the first 15 characters of the name.
- `/proc/<pid>/exe` and `process.execPath` are the runtime itself, and the command line has no link in it.
- Every reader of a unit takes the program from behind the link, and a unit without a link is read as before.
- A service whose program is neither Bun nor Node has a name of its own and gets no link.
- Development stands and `devkit process` on Linux start without a link.

Exact boot proof parses `systemctl show` as ordered multi-value properties. Repeated
`EnvironmentFiles=` lines remain distinct and must match the declared project file followed by the
release-state file; missing, extra, reordered or substituted values fail binding verification.
Every scalar property still requires exactly one value, so duplicate `FragmentPath`, `ExecStart`,
cwd, limit or failure-policy fields cannot overwrite one another during parsing.

Candidate drift filtering derives its systemd ownership set from those exact boot-managed targets.
It admits only `.release/systemd/<declared-unit>` alongside the fixed engine metadata paths; an
undeclared sibling or nested path remains consumer drift. Before Git status filtering, the engine
rebuilds the expected manifest/passport/unit set and requires every unit artifact to be a regular
file with byte-for-byte expected content. A symlink to identical external bytes is therefore not an
engine-owned artifact.

Systemd inspection recognizes only canonical `DEVKIT_RELEASE_*` bindings
(`DEVKIT_RELEASE_SHA`, `DEVKIT_RELEASE_ROOT`, `DEVKIT_RELEASE_STATE_ROOT`,
`DEVKIT_RELEASE_IDENTITY_FILE` for managed application runtimes, and
`DEVKIT_RELEASE_GATE_HANDOFF_DIR` for projects declaring database-reading gates), and wire-kit resolution accepts
only `stitchdevkit.wireService` in a kit's `package.json`. A live process without canonical
`DEVKIT_RELEASE_SHA` and `DEVKIT_RELEASE_ROOT` is observed as unbound rather than adopting any
other environment prefix. Retained generations bound under non-canonical release environment names
or missing `stitchdevkit.wireService` fail binding validation and are refused as rollback targets.
New candidates always emit and require canonical `DEVKIT_RELEASE_*` variables and
`stitchdevkit.wireService` kit manifests.

### Database-gate to activation handoff

Projects that declare at least one gate with `reads: ['database']` may pass build outputs produced
during `database-gates` to the candidate processes started for the same revision without writing to
the live database or to `<runtimeRoot>/state`:

- **Environment contract:** `RELEASE_GATE_HANDOFF_DIR_ENV` (`DEVKIT_RELEASE_GATE_HANDOFF_DIR`) and
  `releaseGateHandoffDir()` are exported from `stitchdevkit/runtime` and `stitchdevkit/release`.
  The variable is reserved by the engine (`ENGINE_RESERVED_ENVIRONMENT_NAMES`) and refused in
  private environment files and fixed `process.environment` declarations.
- **Directory placement:** `<runtimeRoot>/candidate-handoff/<sha>`, separate from
  `<runtimeRoot>/candidate-state/<sha>` so gate scratch state remains `0o750 root:root` and
  inaccessible to service units.
- **Stage wiring:** `database-gates` sweeps prior entries under `<runtimeRoot>/candidate-handoff/`,
  creates a fresh `<runtimeRoot>/candidate-handoff/<sha>` (`0o750`), and supplies the path writable
  only to database-reading gates (never to cached or remote artifact gates). For projects declaring
  database-reading gates, process bindings and revision-bound systemd units include
  `Environment=DEVKIT_RELEASE_GATE_HANDOFF_DIR=<runtimeRoot>/candidate-handoff/<sha>` statically
  (projects without database-reading gates see zero unit changes).
- **Read-only confinement:** `adoptDeploymentAccess` opens `<runtimeRoot>/candidate-handoff` as a
  group traversal barrier (`0o710 root:<unitGroup>`) and sets group read-only modes (`g+rX`, no
  group write, no world bits, ignoring symlinks) inside it before candidate start. Systemd units
  keep `ProtectSystem=strict` with `ReadWritePaths` limited to `<runtimeRoot>/state`, so candidate
  processes can read the handoff directory and cannot write to it.
- **Cleanup and restarts:** Verified `auto`, `deploy`, and `bootstrap` runs remove
  `<runtimeRoot>/candidate-handoff/<sha>` (and its parent when empty) during cleanup; failed runs
  retain it for inspection until the next candidate sweeps it. On subsequent restarts or rollbacks
  the directory may no longer exist, and applications treat `null` or absence as an empty handoff.

A project chooses one typed target-binding strategy for both forward activation and rollback:

- `disruptive` is the compatibility default. `createSystemdSupervisor` stops changed units in
  dependency wave order, writes updated unit/binding files, runs one `systemctl daemon-reload`,
  starts units in reverse wave order, and verifies `/proc` and `systemctl show` readback (pausing
  `singleInstance` roles behind `devkit-switch` when the node declares a switch). It emits a warning
  before mutation, records the policy throughout release evidence, and never claims zero downtime.
  Partial mutation uses the same selective recovery path as any other activation failure.
- `zero-downtime` is an explicit opt-in requiring `availabilityMeasurement`. `createSystemdSupervisor`
  wires every routed role automatically through the node's built-in Go `devkit-switch`
  (`adapters/systemd-switch-handoff.ts`, [`traffic-switch.md`](./traffic-switch.md)) without any
  public handoff factory or consumer router code:
  - **Dual-slot roles (default):** starts a standby unit (`-standby.service`) on the node-issued
    standby port, verifies exact SHA/root/port bindings and HTTP readiness, switches `devkit-switch`
    to the standby port (draining in-flight requests on the predecessor), installs the new canonical
    units and runs one `daemon-reload` while the old ones still run, stops the old canonical unit,
    starts the new one, verifies it, switches `devkit-switch` back to
    the canonical port, and stops/removes the standby unit. Once the final canonical unit is live
    and serving, any failure retiring the standby unit is recorded on
    `processActivation.cleanupFailure` without stopping or rolling back the live final generation.
  - **Single-instance roles (`singleInstance: true` or `{ maxPauseMs }`):** `devkit-switch` holds
    incoming requests under a bounded pause while the canonical unit stops and starts in place,
    verifies HTTP readiness on resume, and lifts the pause after restoring the predecessor on
    rollback. The pause holds that role's own stop, start and readiness only: units are installed
    and reloaded before it begins, and in a release that also overlaps other roles their units stop
    before it and start after it (`adapters/systemd-switch-pause-window.ts`).
  - `evidence.after` is always the final canonical unit snapshot consumed by built-in
    `assertHealthy`, never a standby unit. `processActivation.interruptionMs` is `null` for handoffs;
    external continuity is measured by `availabilityMeasurement`. Missing switch capability or routes
    not yet behind the switch fail closed before symlink, log baseline, or process mutation.

The previously serving side is a process set, not necessarily one release generation. Selective
releases may leave canonical processes on different immutable SHAs, so handoff context and evidence
carry the canonically sorted distinct `previousShas`; the exact process-to-root mapping remains in
`activation.before`. Only non-`skip` target bindings must share `targetSha`. Skipped snapshots keep
their prior PID, restart count, start time, SHA and root through both candidate and final inspection.

`stopPrevious` is treated as mutation as soon as it is attempted: a lost command response may mean
the canonical units are already stopped. Late recovery first restores traffic back to the running
standby candidate (or keeps the pause held), restores the `current` symlink and predecessor unit
checkpoints/bindings, validates `inspectPrevious` against every SHA/root in `activation.before`,
waits for `assertPreviousReady`, and restores traffic to the predecessor before retiring standby
units. If any step is ambiguous, ownership remains `unknown` so the engine never claims an unproven
rollback.

The decision is sealed into the component plan and repeated in intent, activation evidence,
verification, receipt and result projections. Older consumer declarations omitting
`targetBindingStrategy` retain the supported `disruptive` lifecycle.

Activation evidence records each supervisor operation in canonical order (`inspect`, unit/binding
install, `daemon-reload`, stop/start or switch handoff, and `/proc` + `systemctl show` readback).
Verification uses a bounded restart-stability policy driven by observed process identity instead
of a fixed three-second activation delay.

Activation and verification always run in the same process mode. A release may activate by
filesystem link instead of a supervisor, and verification judges activation evidence by the
rules of a mode — so the mode travels with the run, including into the separately spawned fresh
verification. Verification that assumed a supervisor would read every filesystem activation as a
plan production failed to carry out.

## Transports

- Actions: one dispatched workflow run that executes the source gates on its own exact-SHA
  hosted checkout, then calls the same deploy entry with `--dispatched` — the checksum-bound
  bundle over SSH, plus the run's own gate evidence. The whole release is one observable run
  with named stages and a rendered summary. Read-only and idempotent GitHub CLI queries
  (`workflow-run-query.ts`, `workflow-run.ts`, and forge stages via `library/commands.ts`) share one
  retry loop (`transports/gh-idempotent.ts`, `askIdempotentGh`: default 3 attempts, 1 s linear
  backoff) backed by `foreign-text/gh.ts` (`isRetryableGhFailure`): transient HTTP statuses
  (`429`, `500`, `502`, `503`, `504`), status-less Go/`gh` transport errors (`i/o timeout`,
  `TLS handshake timeout`, `connection reset by peer`, `unexpected EOF`, temporary DNS/dial errors),
  and single-call command timeouts are retried within the caller's budget, while non-retryable HTTP
  statuses, auth/CLI errors, TLS certificate errors, and `no such host` fail closed immediately.
  Non-idempotent dispatches (`gh workflow run`, `gh release create`) are never auto-retried.
- Direct: the same checksum-bound bundle over pinned SSH, straight from the operator's machine.
  After the checksummed launcher validates the exact invocation, production accepts it into an
  invocation-scoped transient unit and the SSH call returns. The operator reads the lifecycle only
  through `runtime/invocations/<invocationId>.json` and its named authoritative attempt, then waits
  for the internally selected staging root to disappear as proof that launcher publication and
  cleanup finished. Disconnecting the terminal, SSH client or browser cannot terminate the
  accepted release. The client never scans attempts or falls back to `last-release-attempt.json`.
- Local: same bundle/state machine on the production host itself.

`dispatched` is the server half of `actions`, never an operator choice: it requires the
`GITHUB_RUN_ID` of the run that owns it and verifies the exact SHA is already published instead
of pushing with a read-only token.

Publication is fail-closed for Actions, dispatched and direct releases. Only an explicitly local
release may survive an unavailable origin: it records a durable exact-SHA/ref intent under the
production runtime state and returns `publication.publishDeferred: true`. Before another local
release can name a new SHA, every existing intent must push and verify successfully; continued
origin outage therefore blocks the next release instead of accumulating divergent history.
A repository that names no `origin` has nowhere to publish: a local or direct release returns
`publication.status: 'no-remote'`, records no debt and blocks nothing, and the node keeps the source it was
given. An Actions release still needs an origin, because the hosted run reads the source from it.
Deferred publication never creates or moves a version tag and cannot satisfy promotion evidence.
The decision and its boundary are recorded in
`docs/decisions/2026-08-14-local-deferred-publication.md`.

**The mirror reports evidence; it never produces it.** A project may declare a GitHub mirror
(repository, watcher workflow, environment); a direct deploy then dispatches the watcher
fire-and-forget and posts a Deployments timeline whose terminal state derives exclusively from
the receipt-backed result. By enumerated contract the watcher contains no repository checkout,
no toolchain setup, reads no repository files and executes no consumer code — its inputs are
identity only and its tools are ssh and jq; duplicated rendering is permitted, duplicated
evidence production is a defect. All mirror calls are timeout-bounded and outside the measured
path: GitHub being down changes neither the outcome nor the duration of a release, a dark
mirror is visible data in the result, and anything the mirror shows that the production
attempt/receipt does not contain is a defect in the mirror, not a feature request for it.
`deploy mirror-sync` reconciles this projection from append-only production attempts plus durable
local intents. It backfills missing deploys and rollbacks, completes stale announcements from the
attempt's real terminal status and is idempotent by `attemptId`. Direct/actions deploys invoke it
best-effort before their measured path; a `--local` release writes an intent for that later pass.

`deploy --rollback <sha>` stages the current operator runner in its own scratch. The retained
checksummed runner activates the requested SHA under the deployment lock and leaves its own
attempt. The current runner holds the lock while it verifies the serving SHA and today's probes.
The outer attempt links the retained attempt and records whether the current check passed.
A failed or cancelled current check keeps the activation evidence and records a failed rollback.
The terminal progress, transition and release journal follow the outer attempt.

**Gate command deduplication.** A planned gate whose exact resolved command (executable,
arguments, cwd) the engine has already executed on this very candidate in this very stage —
typically `commands.generate` re-declared as the graph's generate gate — does not run twice.
The evidence does not weaken: the command ran here, once; the gate id stays in
`executedGates`, and the stage log names the single execution. Deduplication never crosses a
candidate or a stage, and a cache-hit prepare (where install/generate never ran) deduplicates
nothing.

**What this mechanism was justified by, corrected.** The 0.8.0 changelog and the task behind
it name "the reference consumer's 31.8s typecheck" as the target. That attribution is wrong,
and it is recorded here rather than quietly fixed: in the attempt it came from, the database
typecheck took **3.7 s**; the 31.8 s belonged to a different command in the same wave,
`bun run check:scripts` (36.7 s today, unchanged). The figure was read by hand out of a log
because `slowestCommands` did not exist yet — that attempt carries `slowestCommands: []` —
and hand-reading a stage log is exactly the error this engine warned a consumer about one
release earlier. The mechanism itself stays: it is generic, it is declared rather than
assumed, and a project with a genuinely slow incremental gate still benefits. Only its
justification changes, and no measurement supports the claim that it saves thirty seconds
anywhere today.

**Gate tool caches.** A project may declare `gateCaches` — paths a gate's own tool uses as its
incremental cache (`.tsbuildinfo`, a linter cache). Declared paths are restored into the
candidate before the gate waves and published to `state/` after green waves only. The gate
always executes in full: the cache is the tool's input, never its verdict, and never a release
artifact — it is removed from the candidate after the waves, so the candidate digest is
untouched. Honesty rules are structural: a full plan never restores (the from-scratch proof
exists by construction); the key binds Bun, the runner (suite), the cache identity and the
declared key files — a consumer lists its tsconfig and the manifest pinning the tool's
version there; a key mismatch, a failed digest or any read error is silently a cold run.
Entries beyond `retainedEntries` are pruned on publication. Attempts and receipts record
`gateCaches: [{ id, hit }]`, so warm and cold are visible in evidence; an outcome a full plan
skipped carries `skipped: 'full-plan'`, so a project is told when the cache it declared is not
used by its ordinary release. Source gates run in a fresh clone on the operator's machine, where
a tool's state never outlived one run: one consumer's type check took 79.4 s and 6.7 GiB there
against 5.5 s and 1.1 GiB with its build info. The source run restores and saves the same
declared caches through the same functions, under this user's local-check state for the project
(`<cache home>/stitchdevkit/local-check/<project id>`), holding its lock and retired with it by
age; the key carries the installed suite's version where a node's carries the runner digest. The
outcomes are the detail of the `gate-cache-restore` operation of `source-gates`. On this side the
cache never decides a release: a state that cannot be held runs the gates cold, a publication
that fails is named in the detail of `gate-cache-save` (`not saved: …`), and a restore that
stopped midway is removed before the gate runs. Reusing a gate's
*verdict* remains outside this design permanently: the engine once had reused gate
attestations and removed them after they let a consumer release for days on gates that only
ever passed thanks to leftover state.

Declaration example (consumer `project-config.ts`):

```ts
gateCaches: [
  {
    id: 'db-typecheck',
    gate: 'db-check',
    candidatePath: 'packages/db/.tsbuildinfo',
    statePath: 'gate-cache/db',
    keyFiles: ['packages/db/tsconfig.json', 'bun.lock'],
  },
],
stateDirectories: [/* … existing …, */ 'gate-cache'],
```

The gate's tool must be configured incremental (`"incremental": true` with a
`tsBuildInfoFile` matching `candidatePath`) — the engine moves the cache, the tool earns the
speedup.

**History repair.** The production repository mirror accepts only fast-forwards: an ordinary
release must never move production history backwards, so a deliberate rewrite on the operator's
branch (a squash, an amend) strands the mirror by design. `deploy --repair-history`
(direct/local, combines with nothing else) is the official recovery: the operator's clean tree
names the intended branch state, a full-branch bundle carries it exactly, the production lock
serialises the forced ref move against releases, and the realigned SHA is verified before the
command reports success. Releases, receipts and retained worktrees are untouched — the bundle
moves only the branch ref. Publication before activation ensures the active revision remains
recoverable even when later candidate gates fail; a failed candidate never becomes active.

Ordinary repair first reads active runtime and trusted lineage and refuses before mirror mutation
when the target abandons that anchor. A legitimate rewrite of active history uses the separate
`--reanchor-equivalent-history <old>:<replacement>` operation. It proves commit readability,
exact tree OID equality, replacement ancestry and unchanged production state under the lock, then
appends a receipt with separate `runtimeSha` and `lineageAnchorSha`. Runtime, rollback and process
evidence continue naming what actually runs; forwardness, impact, migration diff and bundles start
from the proven replacement.

**Snapshot deploys.** `deploy --dirty` (direct/local only) releases a dirty working tree
without a commit. The operator resolves active production before source capture. A committed
active SHA must exist locally and remain on the declared branch; a snapshot active SHA must exist,
be named by its exact `refs/devkit/snapshots/<sha>` ref and share history with the current branch.
Unknown, unnameable or incompatible production identity refuses before a new snapshot ref exists.

The engine captures the tree through a temporary `GIT_INDEX_FILE`; the owner's history, branch,
real index and staged review buffer are never read from or written to. The branch HEAD is retained
as `snapshotBase` source provenance, while `snapshotParent` is the first parent continuing trusted
production history. The topology is therefore explicit:

```text
unchanged branch:       B → S1 → S2
independent branch:     B → S1 ──→ S2
                       └→ B2 ─────↗
```

When the branch is already contained in active snapshot history, the next snapshot has one parent:
the active snapshot. When the branch moved on another arm, the snapshot is a synthetic merge whose
first parent is active production and whose second parent is the current branch HEAD. A committed
active release uses branch HEAD as the snapshot parent because active ancestry is already carried by
the branch. No case weakens `active production is ancestor of target`.

The new commit is named `refs/devkit/snapshots/<sha>` and published without moving the branch. Its
exact source bundle advertises both branch and snapshot refs and includes the branch base, the active
snapshot chain and the target; production verifies the exact ref, exact branch base, exact first
parent, the optional merge parent, trusted parent identity and active ancestry before creating a
candidate. Results carry `snapshot { baseSha, parentSha, branch }`; attempts carry `snapshotBase`
and `snapshotParent`. Local capture retains the active snapshot ref beside the candidate until the
next generation, and production cleanup removes snapshot refs only when release retention no longer
needs them. The strict default deployments: a dirty tree without `--dirty` is an error — deploying
half-finished work is said out loud, never accidental.
An untracked file in a path the project declared outside every shipped byte
(`componentGraph.ignoredPaths`, `impact.ignoredPaths`) does not make the tree dirty: the release
builds the commit, so a task a delivery service drops into `docs/` while a release runs is not part
of it and costs no new attestation. A changed tracked file is dirty in any path, and an untracked file
anywhere else still refuses.

**Returning from a workspace revision.** Production only ever moves forward, and a synthetic commit is not
history. Of everything production's active release has that the release being deployed lacks,
anything not named by `refs/devkit/snapshots/*` is committed history the release would abandon,
and that is refused — in all three places the question is asked: plan impact, bundle boundary
and production sync. On a committed production this is the old rule verbatim; on a workspace
snapshot it lets the ordinary committed release through, because the branch deliberately never
moved for that snapshot. Without this, the only way back onto the normal path was to merge
machine-authored commits into the branch, which the snapshot contract promises never happens.

A return rebuilds everything, because a diff taken against a snapshot describes the wrong thing.
The committed revision is usually byte-identical to the workspace snapshot — that is what committing it means —
so the diff is empty and plans a no-op: the release would publish, report success and leave
production running the snapshot's own build indefinitely. Where the commit does differ, the
comparison is against uncommitted work rather than released history, so the selective plan it
yields describes no release at all. A `--component` intent is therefore refused on a return, and
says why.
The release also prints the paths it replaces relative to what production is serving — reported,
never judged: a snapshot carries refreshed derived files by construction, so no committed
release reproduces its bytes exactly, and a check built on that comparison would refuse nearly
every correct return and teach its own override. The superseded snapshot stays re-deployable for
`retainedReleases` releases on the host; its bytes remain on origin under their own ref
permanently.

**A DevKit update that changed only tooling.** The paths a DevKit update rewrites — the receipt, the archive,
the package files and the locks that name it — are set aside from the runtime impact of a release only when the
update left what an application runs of the package as it was: both receipts name the same release, or state the
same `runtimeGraphDigest` (the files `stitchdevkit/runtime` and `stitchdevkit/release-transition` reach and the
exact versions of the packages they import). Then a commit that changes nothing else plans a `no-op` whose reason
begins `devkit-tooling-only`, and the escalation that sends a control-plane edit to a full release does not apply
to these paths. When the digests differ, or either receipt does not state one (every receipt before 0.227), the same
paths are runtime inputs and the commit is released in the ordinary way. A product edit beside the update, or an edit
of `scripts/release/**`, is judged by its own rule. See `product-release.md`.

**Local release rehearsal.** `release:check` constructs its ephemeral candidate exclusively through
a temporary `GIT_INDEX_FILE`. Even the initial dirty/staged accounting reads the alternate index,
because ordinary `git status` may refresh stat-cache bytes in the real index. Every `read-tree`,
`add`, `write-tree` and ephemeral `commit-tree` receives the same isolated ownership boundary. The
candidate contains current tracked, unstaged, deleted, executable-bit, symlink and untracked
inputs. Local rehearsal records what the real index stages before execution — mode, object id,
merge stage, intent-to-add and path of every entry, read from the file without git
(`local-check-index-content.ts`) — and compares it after success, failure and cleanup;
signal/exit diagnostics also record the comparison. The stat cache and extensions such as the
cache tree are not compared: a `git status` from an IDE or another session rewrites them and
stages nothing. A split index (`core.splitIndex`) is refused by name, because its entries live in
a shared file.
A difference between the two readings is reported, not refused: `reviewBufferChangedDuringCheck`
in the result and a warning line say that what is staged changed while the check ran and that
the verdict is about the working tree as it was when the check began. The check proves a snapshot
taken into an index of its own, so what the owner stages meanwhile cannot make it wrong, and the
guarantee that the check itself never writes the owner's index is a property its tests assert (a
clean buffer stays byte-identical across a run), not a run-time inference from a difference that
the owner's own `git add` produces too. The check never restores over a concurrent write, and a
gate failure is reported as itself. SIGKILL cannot run an exit diagnostic.

**Local-check state retention.** A local check keeps its state under
`<XDG_CACHE_HOME or ~/.cache>/stitchdevkit/local-check/<project id>` — the prepare cache, build
caches and the state directories of the rehearsal — and holds `.locks/<project id>.lock` shared for
the whole check (`runner/local-check-cache.ts`). The owner removes a state root three days (72 h)
after its last use, in two steps a supervisor can drive without naming a path:
`devkit local-check-cache-plan --json` reads the owner's own root and changes nothing; it writes no
lock file either, since a lock nobody created is held by nobody. `devkit local-check-cache-apply
--plan <file>` applies that plan unchanged and prints a `local-check-cache-receipt/v1`. The last use
is the newest write or read of a file, the newest change of a directory or link, and the last time a
check took the lock; an empty lock file is an apply's own and no use. The plan writes it to the nanosecond the filesystem keeps
(`2026-09-21T14:13:20.123456789Z`) and apply compares it exactly: a millisecond instant would round
an unchanged use down and refuse it as used after the plan. Directories count only their change, because listing one updates its access
time and the plan's own walk would otherwise reset the age. The plan refuses a symlink entry, a
non-directory, a name that is not a project id, an unreadable tree, a lock a check holds and an
entry a process works in or holds open (working directory and open descriptors: procfs on Linux,
`libproc` on macOS, `system/darwin-process-use.ts`). A process that runs and cannot be read makes
liveness unknown, and unknown refuses; so does a system that is neither. macOS shows an ordinary
account nothing of what a process of another account holds, and some hundreds of those always run,
so there such a process is judged by its command line: one that names the entry keeps it. Files of
Apple's own services are kept back even from their account; `/usr/sbin/lsof` may read those and is
asked about them alone, and a file it does not name either makes liveness unknown. A check
another account runs on this root still keeps it by the lock. Apply refuses a plan whose digest (`planId`) does not match, a plan
for another root, a changed root and a policy other than this version's. Every expired entry is
judged again under the project's lock taken exclusively without waiting: the same directory
(device and inode), not used since the plan, still old, no process inside. It is renamed to
`.removing-<name>-<uuid>` under the lock and deleted after it, so a check waits at most one rename.
An interrupted removal is planned and deleted as such. Nothing is followed: a link inside a state
root is removed as a link.

**Derived files are judged, not rebuilt.** A file derived from source — a materialised policy — is judged by
`devkit quality check` in the gate, which names the command that writes it again; the release engine
no longer materialises anything. `generatedEvidence` and `snapshot.refresh` no longer exist,
and neither does `materialization-required`.

The materialization owner-index guard compares staged meaning, not the raw `.git/index` file. Its canonical digest
contains every staged path, mode, object ID and conflict stage, resolve-undo records, plus
assume-unchanged, intent-to-add and skip-worktree flags. Git-owned stat and fsmonitor cache fields
are intentionally absent: `git update-index --refresh` may rewrite those bytes without changing
the review buffer. HEAD, branch and the complete refs set remain independent exact guards, while a
real staged object or significant-flag mutation still fails materialization.
Binary Git streams cross the runtime boundary as explicit `ArrayBuffer` values and are normalized
to `Uint8Array` before parsing; the release smoke installs the generated archives in a temporary
consumer boundary and executes its vendored runner under both the package and runtime contract.

For `deploy --dirty`, the engine copies the dirty intent into an
isolated temporary worktree, performs the real frozen install there and seals the synthetic
commit. The real index, unrelated untracked files and dependency directories are never copied
back. Install or sealing failure removes the temporary worktree and leaves both the owner tree
and the last good snapshot unchanged; retry needs no manual cleanup. A clean release never enters
this path. Planning remains read-only. A committed deploy instead verifies clean exact HEAD at
the operator boundary before mirror sync, observer dispatch, SSH, publication or transport.

**Declared workspace sync.** A project may declare `workspace: { path }` — the owner's working
clone on the production host. After every successful committed activation the engine
fast-forwards that clone to the activated SHA, so the folder a human opens always equals what
production runs. The clone is never touched when dirty, and every outcome is structured in the
attempt, receipt and result (`skipped-dirty | skipped-missing | skipped-branch |
skipped-snapshot`): reason, observation time, bounded first status lines and total count, command
exit/stderr when applicable, observed workspace HEAD, requested SHA, previous outcome and last
successful sync. This distinguishes one skip from repeated drift without exposing file contents;
a workspace problem is data, never a failed release. The operator's clone on another machine is
not synced by the engine — it catches up through ordinary `git pull`, and a stale clone cannot
deploy anyway because publication rejects a non-fast-forward.

Gates execute once per release, on a bench whose coldness is a property rather than a claim.
The candidate and the hosted runner of the run driving the release qualify. Direct transport adds
one narrow class: a gate explicitly declared `execution: 'source'` runs in a fresh isolated
exact-SHA operator clone after frozen install and the project's declared `generate` — the same
preparation the node performs before its gates, so a gate importing generated code sees the tree the
node would — while target prewarm runs concurrently. A source gate may depend only on source gates;
the configuration is refused where a source gate names a target dependency, because that dependency
would never run on the bench. A managed application opts its check, lifecycle and test gates in
with `gateExecution: 'source'`. Its sealed
evidence binds source tree, ordered gate definitions, tool identity, runner digest and invocation.
The target fails closed on any mismatch and still executes every target/data/build gate plus build,
migrate, preflight, activation and verification. Omitted execution defaults to target; a source
gate cannot declare database reads. Local deploy keeps all planned gates on the candidate.
The bench installs with `commands.sourceInstall` when the project declares it, and with
`commands.install` otherwise: a production install filtered to the workspaces a node runs lacks
the root tooling a source gate checks with, and the node keeps the filtered one.

The launcher hands the plan, gate evidence, publication and release intent to the engine as the
verified files (`--plan-file`, `--gate-evidence-file`, `--publication-file`,
`--release-intent-file`), never as argument values: Linux bounds one argument at 128 KiB, and a
plan of a large component graph is larger.

The source clone borrows its objects: `git clone --shared` reads them from the project's own
repository, so the workspace owns only its checkout while its gates still see the whole history.
Measured on a consumer with a 1.4 GB pack: 2.52 GB and 20.6 s for the old full copy, 1.11 GB (the
checkout alone) and 2.4 s now. Before anything is written the run checks the free space under its
scratch root against the checkout at the release SHA plus a 2 GiB reserve, and refuses with
`gate-workspace-would-not-fit` naming both. The local check installs through the machine's Bun
cache rather than a private copy under its scratch root. A build slice records the state root it
belongs to under `/run/stitchdevkit/build-slices`, and a slice whose state root is gone is stopped
at the next build's preparation; one whose root exists is left alone even when empty.

Direct and local both stage the artifact into an ephemeral root the launcher accepts and then
destroys. The project's own artifact directory is a build output the consumer keeps, and the
launcher deliberately runs only from a directory it may also remove — so a local transport that
launched in place would be refused on any consumer whose artifacts live inside the repository.
The launcher creates the directory of its own lock file, because bootstrap takes that lock before
the engine has created anything.

For a direct auto release, staging ownership transfers only after `systemd-run` has accepted the
validated invocation-scoped unit. Before acceptance the client removes a failed transfer; after
acceptance the detached launcher owns its trap and removes the artifact at terminal exit. The unit
inherits only a fixed system path plus the launcher's resolved Bun executable, not a caller-selected
path or shell payload. Prewarm and local remain synchronous because their contract requires the
calling process to own completion; a local run is always synchronous. The optional publication file is part of `checksums.sha256`, must reside beside the
verified launcher and becomes engine receipt/event evidence; it is never a caller path.

Every release judges itself against a hard budget and says so in its result: a selective plan
gets the tighter limit, a full plan the wider one, and an excess is named a performance
regression. The verdict is reported, never thrown — by the time a duration is known the release
is live and verified, so failing the command would turn a good release into a red build.

Transport changes delivery only. All modes use the same plan, runner, candidate semantics,
migration/maintenance boundary, process adapter, probes, receipts and fresh verification.
`ReleaseCommandResult` measures repository inspection, planning, publish, artifact assembly,
transport and evidence readback independently from every remote lifecycle, supervisor, verification,
cleanup and fresh-verify span. Any remaining command wall is emitted as explicit unattributed
orchestration time;
parallel spans are presented as overlap rather than incorrectly summed.

The direct `source-gates` envelope ends after its workspace has been released. Its optional
`operations` list records workspace acquisition/preparation, gate execution, exact source
digest, tool identity, process lookup/termination and filesystem removal. These operations
are children of the envelope, so they are not added again to orchestration totals or parallel
prewarm. Failed gate runs retain the envelope and cleanup observations; cleanup failure keeps
the original gate error as well. Process lookup reports `unknown` when inspection is incomplete,
and termination reports `refused` when an identified process cannot be stopped. A successful
filesystem removal does not upgrade an unknown process inspection to success.

## Recovering an erroneous port allocation

`recoverDeploymentReservations({ project, request, nodeContext })` corrects erroneously issued
production reservations by the proven declaration of the running release. It does not change the runtime,
ENV, listeners or SQL and does not remove ownership through retirement. `request` contains the UUID, the
serving SHA, the expected revision and the SHA256 of the original bytes of `deployment-reservations.json`.
The identity and the paths are taken from the project and the node profile; the consumer does not pass an
arbitrary list of new ports.

```bash
bun run deploy recover-deployment-reservations \
  --sha <serving-sha> --request <uuid> \
  --expected-revision <revision> --expected-digest <raw-registry-sha256>
```

The transport builds the serving runner with the installed SDK, calls the native owner and independently
reads the saved receipt. A node-local runner accepts the same command and an explicit
`--node-state-root` / `--node-profile-file`; otherwise it uses the installed profile.

The owner holds the deploy lock and the node locks roots → reservations. It checks the exact Git passport,
its working copy, the ownership of the runtime root, the active SHA, an unchanged activation, the full
process inventory and the canonical live bindings. The effective port is taken from the bounded live
process environment and checked against the exact passport and the saved binding; the process environment
must also confirm the SHA, the release root and the runtime state root. A port obtained through a
supervisor binding need not be present in the raw ENV file. When the snapshot does not report the variable,
the raw ENV must confirm it; a desired/sealed value alone is not enough. The ENV bytes
still enter the source fence, even when the port is confirmed by the process.
The registry revision and the raw digest have separate reasons `reservation-recovery-stale-registry`.
These fences and proofs
are re-checked immediately before the write. The absence of a listener does not allow a correction.
Foreign reservations, external occupants, runtime leases, an active quarantine and an unproven
activation refuse before any change. Only disproven allocations inside the issuance range
with production/null expiry/not-probed are allowed: an ordinary move of a placement by this command is
impossible.

All variables are corrected by one atomic replacement of the registry and one increment of the revision.
The erroneous numbers go into quarantine. The `deployment-reservations/v1` format is kept: old
retained runners read the corrected registry without updating their immutable bundles. A separate
checksum-bound journal in `deployment-reservation-recoveries/{prepared,committed}` records the
intent before the atomic replacement and the proven commit after an independent read of the exact
corrected bytes. The public receipt lies in `receipts/<request-id>.json`; a repeat materializes a lost
delivery from the committed journal without a repeated correction. An interrupted prepared request before
the write completes on the previous snapshot; after the write the exact digest confirms the commit. The
next registry writer first completes a proven interrupted commit, to keep the evidence before a new
write. On unproven drift recovery refuses and issues no success receipt.
A conflict with an existing file refuses before the write. A repeat requires the same request and serving
declaration; a changed request under the previous UUID is forbidden. The original release metadata, failed
attempts and process evidence are not rewritten.

## Service account and OS identity

Managed systemd units declare their unprivileged service account through `boot.user` and
`boot.group` (defaulting from `defineApp`'s `id` or the node's setting `app-account`).
The legacy `ReleaseProcess.osIdentity` numeric `uid`/`gid` field is refused on managed systemd units
in favor of `boot.user` and `boot.group`.

Before mutation, activation checks the node-provisioned non-login service account and unprivileged primary group, executable/interpreter access, absence of writable immutable code, and write access to declared mutable paths. SHA-scoped runtime caches receive their process owner. Host account provisioning, sudoers policy, cross-project secret ACL and rollout acceptance belong to the node owner. The engine does not guess accounts, relocate persistent data, copy an interpreter out of a private home or rewrite host ACL. The first identity cutover must prepare compatible retained bindings or use roll-forward; automatic recovery across an identity mismatch is refused before that generation can start.
