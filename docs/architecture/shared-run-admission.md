---
title: Shared admission of resource-bounded runs
description: One node slot, workload lifetime and enforcement envelope for all connected launchers.
type: architecture
status: active
created: 2026-10-01 22:54 +07:00
updated: 2027-01-01 02:51 +04:00
---

# Shared admission of resource-bounded runs

Admission counts runs. The envelope bounds the process tree. Headroom checks the current
capacity of the machine and of all effective ancestors. None of the three mechanisms replaces the
others. All launchers of a node use one queue and one number of `places` from
[its settings](./node-settings.md), not a registry or scheduler of their own.
A node without a profile or without these settings has no declaration; a damaged or unavailable file yields
an explicit refusal with a cause.

## Composition for SDK consumers

All the listed exports are available from `stitchdevkit/release`, except `runNodeWorkload`:
it lives in `stitchdevkit/release/run-observation`.

| API | Purpose |
|---|---|
| `runNodeWorkload({...})` | Run a finite disposable payload through the shared admission, headroom, guard and cgroup; hold the slot until the tree is proven stopped |
| `nodeRunAdmission({label, profileFile?, signal?, waitMs?})` | Atomically take a shared slot; the default lock wait is 10 seconds |
| `admitRun({stateRoot, concurrentRuns, label, signal?, waitMs?})` | The same implementation for a caller with an already resolved node context |
| `envelopedRunCommand({wrapper, command, args})` | Apply the envelope to the real payload argv |
| `stopRunEnvelopeScope({unit, manager})` | Stop only its own resolved scope on cancellation/cleanup |

For a finite workload the consumer uses the ready composition:

```ts
import { runNodeWorkload } from 'stitchdevkit/release/run-observation';

const result = await runNodeWorkload({
  label: 'compile',
  mode: 'disposable',
  profileFile,
  executable: 'bun',
  args: ['run', 'build'],
  cwd: repositoryRoot,
  scratchRoot,
  budget: { memoryMb: 256, cpuPercent: 50, scratchMb: 8 },
  env: runEnvironment,
  signal,
  timeoutMs: 120_000,
  maxOutputBytes: 1_048_576,
});
if (result.status === 'refused') throw new Error(result.reason);
if (result.exitCode !== 0) throw new Error(result.reason ?? 'build failed');
// result.stdout/stderr are the original bytes, result.exitCode/signal the payload outcome.
```

`timeoutMs`, `maxOutputBytes`, `cwd` and `scratchRoot` are required. They bound the particular
run. The optional `budget: {memoryMb,cpuPercent,scratchMb}` sets a smaller budget for the
operation; each limit must be no higher than the corresponding `node.policy.budget`.
Without `budget` the full node budget is used. The node policy remains the source of
placement, concurrency and the shared slice share; a smaller request does not fix
an invalid policy.
An explicit request budget requires a new scope: the low-level resolver refuses with
`run-envelope-unenforceable` if the caller is already inside a held run scope. Reusing the
parent scope is not passed off as applying new kernel limits.
`envPolicy` is declared-only by default:
the consumer passes the allowed environment, including PATH for a relative executable.
`onOutput` receives the original bytes; capture can be disabled. A manifest with environment/stdin has
mode 0600 in the owner state; secrets are not passed through argv.

The guard is shipped as the internal package entrypoint `entrypoints['workload-guard']` (not a linked `node_modules/.bin` binary). A source Bun consumer
gets the default runner from the package. A compiled consumer passes `guardCommand` with the installed
DevKit guard: for example, `['/usr/local/lib/stitchdevkit/apps/current/node-workload-guard']`.
The node installer includes this internal entry in one multicall binary. An embedded `$bunfs` path
does not count as an external executable; a compiled caller without a guard gets an explicit refusal.

`admitRun`/`nodeRunAdmission` is the lower process-slot level for an owner that holds the
envelope lifetime itself. Its record without a workload does not prove the absence of supervisor
descendants that outlived it. A manual `finally { admission.release() }` is allowed only after the
whole payload tree is confirmed stopped; the shared launcher ensures this order itself.

`admission.release()` does not inherit an already cancelled signal: cleanup must return the slot after
the payload stops. A direct `releaseRun({stateRoot, admissionId, signal?, waitMs?})` uses the UUID
of the particular admission. An old closure does not release a new run of the same PID. Two jobs of one
supervisor PID take two places. A refusal does not start the payload. Cancellation of a pending lock
returns the original `signal.reason` and leaves no admission.

Every admitted record keeps `{admissionId, pid, label, admittedAt, process}`; the process identity
includes `{platform, bootId, namespace, startId}`. A verified death or a different lifetime identity
frees the place; age and unavailable observation do not prove that. One function of the shape
`probeProcessOwner` (`probeOwner`) decides: production executes the StitchKit check, a test substitutes
it whole, so the test executes the same decision as the node. The registry lock is the node flock
(`withNodeStateLock`, name `run-admissions`, see `node-control-plane.md`, "One lock primitive");
registry publication is `writeFileAtomic` from `stitchkit/files`, file mode 0640. The kernel releases
the lock together with the process, so there is no owner that has to be judged by age.
Corrupt/permission-denied state refuses with a cause.

## A project's heavy run: one command

The node's place is taken not only by the DevKit gate. A project wraps its full run (the shared gate,
`verify`, a run of all suites) in the package's command with a typed `--kind`:

```bash
devkit run --label <project>-<run> --kind <quality|gate|verify|release|build|test|acceptance> [--memory-mb <mib>] -- <command> [arguments…]
devkit run --label <project>-<run> --kind test --wait 1800 -- <command> [arguments…]
devkit run --label <project>-<run> --kind test --shards auto -- bun test [arguments…]
devkit run --label <project>-<run> --kind gate --plan .devkit/check-plan.json
```

Pass `--memory-mb <mib>` (or `memoryMb` in `runInNodePlace`, `withNodeRunPlace`, `takeNodeRunPlace`,
`runStepPlanInNodePlace`, or `admitScriptRun`) when a run needs less memory than the node's full
envelope ceiling: the narrower ceiling is enforced as `MemoryMax`, recorded in queue/admission
budgets, and judged against live headroom so a short quality run that already fits in available
memory never pauses development stands. Exceeding the node policy ceiling refuses with
`run-workload-budget-exceeded`.

Inside a repository with `.passport.json`, omit `--project`: DevKit reads `identity.project` from the
nearest `.passport.json` automatically (`passportProjectOf(process.cwd())`). Keep `--project <id>`
only as an explicit override when launching outside a repository passport. `devkit doctor --run-queue`
refuses `--observe-only` bypasses on heavy scripts, unwrapped heavy scripts, redundant `--project`
flags that duplicate `.passport.json`, and contradictory `--project` values, and emits a non-blocking
advisory (`compound-shell-without-plan`) when `devkit run` wraps a compound `sh -c 'a && b'`
chain without `--plan <file.json>` (`run-step-plan/v1`).

The command runs in the node's scope with its budget; its output and exit code remain its own; the
lines of `devkit run` itself go to stderr. When a run executes inside a cgroup scope (both when
opening the scope and on nested calls inside a held scope), `withNodeRunPlace` / `runPlaceEnvironment`
strips inherited D-Bus session-bus variables (`DBUS_SESSION_BUS_ADDRESS`, `DBUS_SESSION_BUS_PID`,
`DBUS_SESSION_BUS_WINDOWID`, `DBUS_STARTER_ADDRESS`, `DBUS_STARTER_BUS_TYPE`) so child processes
such as headless Chromium cannot ask `systemd --user` to migrate them into `user.slice` outside the
admitted slice and teardown boundary. Across every platform and admission mode (cgroup-scoped,
queue-only, unmanaged `withNamedRun`, `devkit verify --gate` / `verifySelf`, release stage, desktop,
library, node-job, consumer-update, Chromium probe and ambient workload-guard commands, plus
`bun run gates`), DevKit also strips inherited Bun inspector variables (`BUN_INSPECT`,
`BUN_INSPECT_CONNECT_TO`, `BUN_INSPECT_NOTIFY`, `BUN_INSPECT_PRELOAD`) from child environments so
stale or live editor debugger sockets never crash isolated parallel workers or attach automated runs
to an interactive debugger; explicit caller `env` / `additions` still take precedence on APIs that
accept them, while `verifySelf` / `devkit verify --gate` strips them unconditionally from its gate
child environment. The compiled `devkit` (`stitchdevkit-node`, which reads no `.env` and no `bunfig.toml`), all packaged `devkit-*` CLI wrappers (`#!/usr/bin/env -S bun --no-env-file`),
and DevKit's internal Bun re-entry spawns also disable Bun's automatic `<cwd>/.env` (and `<cwd>/bunfig.toml`)
loading so a project's working-directory `.env` never leaks into the wrapper or into non-Bun children
such as `playwright` or `vitest` before the child decides whether to load dotenv itself; explicitly
passed caller environment variables remain intact. The order is one for all runs of the node
(`node/run-place.ts`, `withNodeRunPlace`): envelope → place → memory headroom → scope → return of the
place. The place is asked for before memory: on a node where the place is taken, memory is short
because of the run that holds it, and the refusal that names that run is the one that can be acted on.

A run stands in the node's line unless it says otherwise: two hours when nothing is named
(`DEFAULT_NODE_RUN_WAIT_SECONDS`), `--wait <seconds>` for another limit, `--no-wait` to be refused at
once.

| What is on the node | Waiting (the default, `--wait <seconds>`) | `--no-wait` |
|---|---|---|
| the place is free and nobody waits | the run goes | the run goes |
| the place is taken, or another run is before this one in line | queue: a line saying whom it waits for, when that changes and once a minute; the place goes to the first in line; when the time is up, `command not started: …` with the waiting time, code 75 | `command not started: run-admission-full` or `run-admission-queued` naming the holder or the first in line, code 75 |
| the `run-admissions` lock is held past one write window (10 s) | treated as busy (`run-admission-lock-busy`): waits and retries both asking and queue entry within `--wait` (bounding each lock attempt to the remaining wait); when the time is up, one-line `command not started: …`, code 75 | one-line `command not started: run-admission-lock-busy: …`, code 75 |
| no memory for the budget, stands hold it | pauses active stands incrementally in the order of `pause-stands`, stopping as soon as live headroom fits the run's memory budget, and restores them on any outcome (success, failure, signal); if still short with no other run active, measures for 30 s more with the stands paused, since a compiler outside the queue takes gigabytes for some seconds, and then refuses, naming online non-pausable stands | the same |
| no memory (held by another run) or disk for the budget | it waits for other runs to give them back, as for the place, the place returned meanwhile | refusal `run-headroom-insufficient`, code 75 |
| the envelope is not declared | the command runs without resource limits and registers a local named run on macOS or Linux | the same |

A refused command did not run: `devkit run` prints a single `command not started: <reason>` line to stderr without a stack trace and exits `75` (`RUN_REFUSED_EXIT`) on any admission refusal or pre-start lock/registry/policy failure so callers distinguish «command did not start» from a failing command's exit `1`. Code `64` is a command-line or `--plan` error of `devkit run` itself, and `130` is `SIGINT` while waiting in line.

For remote non-interactive SSH execution through a node's queue, `stitchdevkit/release/run-observation` exports `wrapRemoteDevkitRun`, `isRemoteDevkitRunUnavailable`, `RUN_REFUSED_EXIT` (`75`), and `COMMAND_NOT_STARTED_PREFIX` (`"command not started: "`). `wrapRemoteDevkitRun` produces one POSIX subshell that resolves `devkit` and `devkit run` across `PATH`, `/usr/local/bin`, and `$HOME/.local/bin` (ignoring shell functions, directories, and unset `HOME`), wraps the payload inside `/bin/sh -c --` so inner redirects stay isolated from `devkit run` stderr diagnostics, and exits `75` with `command not started: …` without falling back outside the queue when DevKit is absent. `isRemoteDevkitRunUnavailable` classifies `RUN_REFUSED_EXIT` or a non-zero exit carrying a line starting with `COMMAND_NOT_STARTED_PREFIX` as unavailable while returning `false` for `0`, signal termination (`null`), and ordinary user-command failures.

A run
started inside an already admitted run (the `DEVKIT_NODE_RUN` variable and a cgroup that
ends in the named unit) takes no second place: a gate inside `devkit run` and
`devkit run` inside a gate are counted once. A release's bounded build scope
(`devkit-build-<uuid>.scope`, a command with `buildResourceLimits` or a build class) is such a run too:
it sets the variable with its own unit, so a gate that starts `devkit run` inside declares the
peak of its own suite, and its nested run neither waits for the node's place nor measures the node
again (its `scratchBytes` is `null`: the release, not the scope, bounds scratch). From its own script a project calls the same through
`runInNodePlace` from `stitchdevkit/release`. A heavy script that takes its place itself calls
`admitScriptRun({ label, kind, task?, script: import.meta.path, interpreterArgs? })` first: inside a
place it answers `{ status: 'inside', args }` and the script goes on with those arguments; outside
one it runs the script again in a place and answers `{ status: 'ran', exitCode }`, the script's own
code or 75 when the node refuses. `--wait <seconds>` is read from the script's arguments and is in
neither `args` nor the command run again: a script started by hand inside a place still carries the
flag, and one that reads its arguments strictly would refuse it. Products kept a copy of exactly
this in `scripts/node-run.ts`.

### What a run says about itself

`devkit run` and `devkit run` refuse a run that names no `--kind` (`run-kind-missing`, exit 64,
with the kinds in the message) before it stands in any line: a run without one reads as a faceless
«run» to whoever watches the node. `--task <reference>` names the task the run is for, a reference
without spaces that DevKit stores and never resolves; several stand one after another. Who started the run is read, not asked: a
session whose variable names it and whose control-group scope holds the process is the initiator
by `boundary`; where only the variable names it (a host without control groups, or a process
outside the scope) it is the initiator by `environment`, which is what the caller says and is shown
as such; a bare shell has none. Both travel beside the place and the wait as `run-origin/v1`
(`run-places/origin-<id>.json`), a file of its own because the launcher and waiter records are read
strictly by every DevKit on the node, and `readNodeQueue()` joins them to each holder and waiter as
`task` and `initiator: { address, proof } | null`. Structured actor identity (`ActorSchema`, resolved
through the shared `resolveActorAsync` detector across StitchMux `whois`, standalone agent harness
markers and Antigravity `transcript.jsonl`, CI metadata, and interactive TTY) travels in its own
sibling `run-actor/v1` sidecar (`run-places/actor-<id>.json`) so older DevKit versions on the node
continue parsing `run-origin/v1` strictly while `readNodeQueue()` exposes `actor: Actor | null` on
both `NodeQueueHolderSchema` and `NodeQueueWaiterSchema` (with `Actor` and `ActorSchema` re-exported
from `stitchdevkit/release/run-observation`). Malformed `DEVKIT_ACTOR` overrides degrade to `null`
instead of blocking admission; corrupt `run-actor/v1` sidecars fail `readNodeQueue()` closed as
`unavailable`. The checkout working directory (`cwd`) travels in its own sibling `run-cwd/v1`
sidecar (`run-places/cwd-<id>.json`) so older DevKit versions continue reading shared queue and
launcher records strictly, while `readNodeQueue()` exposes `cwd` on both `NodeQueueHolderSchema`
and `NodeQueueWaiterSchema` and `readNodeRunHistory()` persists `StartedRun.cwd` on `RunTimeSchema`.

### The compilers of a run share its places

Every process a run starts shares one directory of compiler places (`DEVKIT_COMPILER_SLOTS`,
`packages/sdk/src/compiler-admission.ts`): the workers of `bun test --parallel=N`, the shards of
`--shards`, whatever the command starts. `devkit run` names the directory in the run's scratch; a
run whose environment already names one keeps it. Without it each process held three compilers of
its own, and `--parallel=2` held six.

The gate decides its places once, for all its stages, in its own scratch (`scripts/gates.ts`), and
hands the directory and the weight log to the gate account, so the native lanes, which keep root,
and the ordinary stages take the same places. While each stage decided for itself, the suite and the
native lane, which run beside each other in one scope, each took the whole 9 GiB envelope for two
compilers: four `tsc` of 2.3 GiB met in the scope, and the kernel killed two of them and the run.

How many places the run has follows from what one compiler weighs
(`packages/sdk/release/src/node/run-compiler-places.ts`): `min(3, floor(memory × 2/3 / weight))`,
at least one, where memory is the tighter of the run's limit and its cgroup's, and two thirds is
what compilers may hold beside the processes that start them (three compilers of 1.85 GiB with their
`bun test` held 5.9 GiB of a 9 GiB envelope). The weight is declared (`--compiler-memory-mb <mib>`),
measured by the last run of the same command in the same directory, or assumed at 3072 MiB, above
the heaviest compiler measured on a node (this package's library emit, 2805 to 2854 MiB). The
decision is printed before the command:
`→ compiler places: 2 (envelope 9216 MiB, per place 3072 MiB assumed until a run measures it)`.

A process that holds a place samples the processes it started after taking it, once a second, and
writes the heaviest tree to the run's weight log when the place goes back
(`packages/sdk/src/compiler-weight.ts`). The run keeps the heaviest as
`$XDG_CACHE_HOME/stitchdevkit/compiler-place-memory/<key>.json` for its next run. A process of a
run that names no places still holds its own compilers to three places, so one test that
type-checks four projects starts three compilers, not four. `--observe-only` takes no place and
names no compiler places.

### A retry is a run of its own

`devkit run --attempts <2-5>` runs the command again after a failure, and each attempt takes the
place anew: the place goes back when the command ends, and the next attempt stands in the line.
A script that retries inside one `devkit run` holds the place between its attempts — measured, 52
minutes of place for 30 minutes of build while another project's gate waited 34.

### What a run is for and what it will do

Runs of one label look the same in the line, so a run says there whom it serves and what it does:

```bash
devkit run --label app-build --kind build --steps types,screens --task app:card-1.md --task app:card-2.md -- ./build.sh
```

```text
   1.    app-build (app), PID 4242: types, screens, for app:card-1.md, app:card-2.md, since 2026-12-01T10:00:00.000Z, …
```

| Option | What it says |
|---|---|
| `--task <reference>` | a task the run is for. It stands once for each, however many there are; the same one twice is one |
| `--steps <a,b,…>` | the parts of the run by name. Nothing counts them, and the exit code is the command's own |
| `--progress-steps <a,b,…>` | the same names, for a command whose lines count them ([below](#steps-of-one-long-program)) |
| `--plan <file>` | the names are those of its steps |

`readNodeQueue()` gives a waiter and a holder `task`, the first one, and `moreTasks`, all the others; `steps`,
the first 64 names in their order, and `moreSteps`, how many follow them. All but `task` are absent when
there is nothing to say: the parts of `--progress-total` are counts, not names. The words lie in
`run-places/description-<id>.json` (`run-description/v1`), a file that older DevKit versions on the node do
not open, and go with the run when it leaves. The run history keeps `task` and `moreTasks`.
A row that `devkit queue` prints names four tasks and how many more there are. A DevKit before 0.338 reads at most 20
tasks of a run and answers `queue-unreadable` or `registry-unreadable` for more.

A request that comes while the run still waits joins it:

```bash
devkit queue describe --run 4242 --task app:card-1.md --task app:card-3.md --steps types,screens,sound
```

- What is named replaces what the run named; what is left out stays. The run is named by its process or by
  its id in the line, and `--json` answers with `node-run-describe/v1`.
- Its place, its waiting time and its budget stay. Only words change: the command is what it was, so a
  command that serves several requests reads them from its own list when it starts.
- The run takes the last words with it under the lock of the line. One with `--progress-steps` counts
  against the new names, and the next attempt of `--attempts` goes on with them.
- A run that does not wait is left as it is, and the command exits 3, which nothing else does. The word on
  the error channel says why: `run-describe-started`, it has its place, so what came later needs a run of
  its own; `run-describe-target-not-found`, it is not in the line. It has ended, or it was started a moment
  ago and has not asked for its place yet, which the caller tells by whether its process lives.
- The steps of `--plan`, `--shards` and `--progress-total` are the command's own: `run-describe-steps-fixed`.
  A waiter of an earlier DevKit, or one of `runNodeWorkload`, would not read the change:
  `run-describe-unsupported`.

### Waiting for a shared resource before taking a place (`--needs`)

A run that requires an exclusive shared resource (such as a virtual display or a dedicated hardware
device) declares it with `--needs <resource>` (repeatable, up to 8 distinct lower-case slugs;
refused with `--kind wait` and `--observe-only`). Declared resources travel beside each admission
and queue waiter in `run-places/needs-<id>.json` (`run-needs/v1`), so older DevKit versions on the
same node continue reading `run-admissions/v2` and `run-queue/v1` without unknown keys.

- **No idle place while blocked:** before granting an ordinary or short place, admission checks
  whether any declared resource is held by another living run or by an external `flock` lock file
  configured in the node setting `resource-locks` (`<resource> -> <absolute path | $TMPDIR/<relative>>`).
  On macOS, when the external program derives its lock path from `_CS_DARWIN_USER_TEMP_DIR` rather
  than `TMPDIR`, store the resolved absolute path (e.g. `$(getconf DARWIN_USER_TEMP_DIR)<file>`) so
  `TMPDIR` overrides under `launchd`, SSH or tests stay aligned with the external lock.
  If busy, admission refuses with `run-admission-resource-busy`, the run waits in the queue without
  holding a place, and `headOfLine` skips waiters blocked on a busy resource so ordinary runs pass
  ahead and take free places immediately.
- **External `flock` probe without self-deadlock:** DevKit probes configured external lock files
  non-blockingly (`O_RDONLY | O_NOFOLLOW` + `flock(LOCK_SH | LOCK_NB)`, never creating a missing
  file; unreadable or symlinked lock paths fail closed with `run-resource-lock-unreadable`). DevKit
  does not hold the external `flock` while running the child command, so the program inside can
  still acquire its own `flock` normally; granted runs receive `DEVKIT_RUN_NEEDS=<comma-separated>`
  in their environment so inner tools can tell that the queue already serialized the resource.
- **Crash recovery and queue visibility:** if a holder is killed with `SIGKILL`, liveness
  reclamation removes its `needs` sidecar along with its place and the kernel releases any inner
  `flock`. `readNodeQueue()` exposes optional `needs` on holders and optional `needs` and
  `waitingForResource` (`{ resource, holder: { kind: 'run', id, label, pid } | { kind: 'external' } }`)
  on waiters, and `devkit queue` prints both who holds a resource and what each blocked waiter is
  waiting for.

- **A run that did not declare is named:** on a node that sets `resource-locks`, an admitted run is
  watched for the lock files its `--needs` leaves out. A run that used one is told at its end, and
  its record keeps it:

  ```text
  → used "display" without --needs display: waited for it at least 6 min 20 s while holding its place
  ```

  Only what was seen is said. A look is taken once a second (`release/src/run/shared-file-use.ts`), at
  the processes below the run:

  | System | What says the run uses the file | What says it waits |
  |---|---|---|
  | Linux | an exclusive `flock` of its process in `/proc/locks` | its process is blocked on that lock |
  | macOS | its process has the file open; who holds the lock is not told | a process that had the file open before the run still has it |

  A program that asks for the lock again and again is not blocked, so on Linux it is named without a
  time. On macOS the other processes are asked once in ten seconds: a holder that came in the last
  seconds before the run is not known to be first, and that wait is not counted.

### A light run takes the place of its resource

The places are counted so that the work of the runs fits the processors. A run that looks at a screen, a
phone or a virtual machine mostly waits for it. The resource it names with `--needs` lets one run work at a
time already, so a light run takes that place and no ordinary one (`run/resource-place.ts`).

**Which run is light.** One whose finished runs took no more than one processor on average: most of the last
10 of its command, or of its label while no run of the command was measured and the label has at least 3.
A failed run counts, one stopped from outside or over within 10 seconds does not. No option says it. A build
that needs a compiler for itself takes several processors, so it waits for an ordinary place as before.

**Which run never is.** One of `--kind build`, and one started with `--heavy`. The flag is for work done by a process
the run cannot be measured with, such as a service that was there before it. Such a run takes no
[place for short runs](#short-runs-do-not-wait-for-long-ones) either.

**Whose turn it is:**

- Nobody waits behind a light run for an ordinary place, and it waits behind nobody who needs another resource.
- Light runs take a free resource in the order of the line.
- A run that needs the resource and an ordinary place is passed by light ones, because the resource would stand
  idle meanwhile. It goes first once it was raised, once its delivery goes first, or once it has waited half an hour.

It stops no stand for memory, and on a node with budgets it is counted at what it needs, as a short run is.
`devkit queue` says `in the place of its resource` of a holder and `light: takes the place of its resource` of
a waiting run, and does not count it among the held places. In JSON, in the node snapshot and in the history
that is `resourcePlace`.

What is measured is the CPU time of the run and of the processes it started. On macOS `launchd` starts the virtual
machines and simulators, so they are not below the run that called for them, and they are counted with it
(`system/launchd-guests.ts`):

- The run called for one when `simctl`, `xcodebuild`, `tart`, `vfkit`, `lume` or `limactl` was seen among its processes.
  They are looked at once a second.
- Everything in such a guest counts. Of one that ran before the run only what it takes from then on does, and its
  memory does not.
- Two runs that called for guests of one kind at once are both counted with all of them, because the process table does
  not say which works for whom. A run measured too high waits for an ordinary place, one measured too low overloads the
  machine.

An app or another service the system starts for a run is not in it, so such a run can load the machine more than its
history says. The load of the whole machine is asked for that reason too, `--memory-mb` names the memory it needs, and
`--heavy` keeps it out of the place of its resource.

An older DevKit counts a light run as one more holder of an ordinary place, so its run refuses a place that is free.
That place goes to the next run in the line meanwhile. Once the older run has waited half an hour, the others wait for it.

### A run is not started behind a check known to fail

`--unless-failed <label>` refuses the run at once, before the line, when the last run of that check on these very files
failed (`node/known-failure.ts`). A long suite that begins behind a red type check ends red as well, and the whole line
has waited for it:

```bash
devkit run --label types --kind quality -- bun run typecheck
devkit run --label suite --kind acceptance --unless-failed types -- bun run test:e2e
```

The refusal is `run-check-known-failed` with code 75, and says when the check failed and at which step. The flag may stand
several times, and may name the label of the run itself: then a red suite is not run again until a file changed.

- **The same files** are equal `revision.tree` of the run history: every file Git does not ignore, committed or not.
- **Only what is known refuses.** Files that nobody checked, a check that was stopped, a check of another checkout and a
  directory outside Git let the run go on.
- **A check that was red for another reason**, such as a busy port, is run again; its next pass lifts the refusal.
- The check is asked once, as the run is started. One that fails while the run waits does not take it out of the line.

### A check started again replaces the one that waits

A session that starts its check again while the first one still waits has one of them in the line
(`run/run-supersede.ts`). The later one takes the place and the waiting time of the earlier one, which ends with code 75
and `run-superseded`, naming the PID of the run whose result to read. No check is lost: a run that waits has read no source
yet, so the later one reads what the earlier one would have.

Two runs are the same check when all of this is equal: the session or person that started them, the label, the project, the
directory, the command, `--needs`, `--delivery` and the environment (without `_`, `SHLVL` and `OLDPWD`). Where one of the first ones
is not known, nothing is replaced. These stay as well:

- a run that works already;
- a run raised by its own name;
- a run of an earlier DevKit;
- a gate or a script that takes its place through the package, because it names no command.

### No run starts on an overloaded machine

While other runs of the queue work, one more starts only when the machine has room for it:

| What is asked | When the run waits |
|---|---|
| the processors | the load average of the last minute, or the load of the last seconds, is at or over the setting `load-limit` for each processor, 4 unless set |
| the last start | another run started less than 15 seconds ago, so the load does not show it yet |
| the swap | as much of it is used as the setting `swap-limit` says, in gigabytes, and the machine still writes to it; not asked unless set |
| the room for compressed memory, on a Mac | 40% of it is taken, until it is below 30%; from 60% [nobody starts](#the-newest-run-is-stopped-before-the-mac-is) |
| the memory, on a node without budgets | what the run needs is not free beside what the others were promised: what `--memory-mb` names, or a quarter more than the most its last passed runs were measured at (the failed ones count while none that passed was measured), or a sixteenth of the machine's memory until one of them was measured |

On a node with budgets the memory is judged [by the budgets](#a-projects-heavy-run-one-command).

- **It holds for every place**, ordinary, short or of a resource. A run that starts
  [out of turn](#start-a-run-out-of-turn) is not asked, except for the room for compressed memory at 60%.
- **It never stops the queue.** Work outside the queue may load a machine all day, so a run that is next starts
  when no other run works, unless the room for compressed memory is at 60%. The ordinary places and those of the
  resources then take turns by the wait.
- **The refusal** is `run-admission-machine-busy` with the numbers, their limits and the settings. A run that waits
  outlasts it, `--no-wait` ends with code 75.
- **A run that works is left alone**, however far the machine is over its limits. Only a Mac at 60% of its room for
  compressed memory [stops the newest one](#the-newest-run-is-stopped-before-the-mac-is).
- **`devkit queue`** says the same under the number of places while runs wait, and `readNodeQueue()` has it as
  `machine: { status: 'overloaded' | 'unmeasured', detail }`. The field is omitted when the machine has room or nobody
  waits. A reader is shown the swap by a measurement up to five seconds old, one for all readings of a process, because on a
  Mac each one starts `sysctl`. A place is given by what is measured then.
- **A run whose memory is not free is passed.** The runs that fit go before it for half an hour from its first refusal
  for memory (`run/memory-turn.ts`), and it has its turn as soon as the memory is there. After that no other run starts,
  in whatever place, until the ones that work have ended and it starts. A run that was raised, or whose
  [delivery goes first](#a-delivery-goes-first), is not passed at all. A run out of turn starts before it.
- **The number is explained.** The refusal says what the run needs, what is free and where the number is from: the option,
  or which of its last runs was measured at the most, and when. A run that has to wait for its turn first hears it as the
  wait begins. When the number is wrong, name another one with `--memory-mb`. `devkit queue` shows the memory such a run waits for and until when the others pass it, and
  `readNodeQueue()` has it as `waitsForMemory: { bytes, since, until }`.
- **Memory promised to one run is not free for the next.** A run takes minutes to reach what it needs. What the runs that
  work were let in by and do not hold yet is taken off the free memory (`run/promised-memory.ts`), and the refusal names
  it. So two runs that do not fit together do not start one after the other. A run of an earlier DevKit did not say what
  it needs and is not counted.
- **What could not be measured holds nobody back.** The run says it once and goes on, because a busy machine is the one
  that answers late. It is never read as 0.
- **Runs start one by one.** Free places used to go to every waiting run in the same half second, all of them judged by
  one reading of a load that had none of them in it. Now the next run beside others starts at least 15 seconds after the
  last one, in an ordinary place or in that of a resource, and is judged by the load as it is then. The refusal is
  `run-admission-start-gap`; it names the run that has just started and the seconds that are left, and a run that waits
  outlasts it. It is asked last, so whatever else holds the run back is said instead. So nothing starts in the same second as a delivery or a virtual machine. A run in a place kept for
  [short runs](#short-runs-do-not-wait-for-long-ones), a run out of turn and a run that is alone are not held.
- **The load of the last seconds** is worked out from two readings of the average, 15 to 60 seconds apart
  (`run/recent-load.ts`, kept in `run-places/load.json` of the queue). The average forgets by a known rule, so what a
  machine that is filling up runs now is seen a minute before the average says it: a virtual machine or a simulator
  that starts slowly holds the next run back by what it really asks for, and nobody has to declare its weight. Without
  an earlier reading only the average is asked. With `load-limit` 0 there is neither this nor the gap.
- **A short peak passes.** The load is an average, and a run that waits asks anew every five seconds. The
  settings are read then too, so a limit that is raised or lifted works for the runs that wait already.
- **Swap that is only full holds nobody back.** The pages of programs that sleep stay there for hours after the memory is
  free again. From `swap-limit` on the run looks whether the machine still writes to swap, at least 100 pages a second
  since its last look, or over one second at the first.
- **Who makes the load** is named after the numbers: the three busiest pieces of
  [heavy work outside the queue](#heavy-work-outside-the-queue-is-seen-and-refused), measured for a second and at most once a
  minute, on a node that declares `outside-queue`. The load average counts that work, so the queue waits for it. DevKit does
  not lower its priority: it belongs to a session that did not ask for that.
- **Why 4.** A load of one for each processor is an ordinary hour of a machine people work on, and a limit there
  would leave the queue with one place. With `load-limit` 0 the load is not asked. A machine that runs virtual machines
  and simulators needs a lower one: each of them is one run in the queue and starts hundreds of processes at once.
- **Why no swap limit unless set.** Pages of programs that sleep stay in swap for days after the peak that moved them
  there, so how much is too much depends on the machine. Set it above what the machine holds at rest.

### A run on a Mac has a limit too

A run in a scope is held to its memory by the kernel. macOS has no such scope, and `taskpolicy -m` holds one process and
not what it starts. With the setting `run-memory-limit` DevKit weighs the whole tree of a run once a second
(`node/run-memory-guard.ts`) and ends all of it when it holds more gigabytes than that, or than its `--memory-mb` when
that is more:

```text
run-memory-exceeded: the run was stopped, because its processes held 36.3 GiB and may hold 24.0 GiB (the setting run-memory-limit, or --memory-mb when it names more); the largest was swift-frontend, PID 4242, with 12.1 GiB
```

- The run ends as a stopped command does, usually with code 137. This line tells it from a test that failed.
- What counts is the footprint, which Activity Monitor shows as well. macOS compresses memory, and a Swift build that
  held 9.4 GB had 4.7 GB resident.
- A virtual machine or a simulator is not in it. `launchd` starts it, and which of two runs it works for is not known.
- A run may grow for up to a second before it is stopped.
- Without the setting no run is stopped, and neither is one on a machine that does not queue its runs (`places`).

### The newest run is stopped before the Mac is

macOS compresses memory before it writes it to swap, and keeps it in segments whose number has a limit. At the limit
the kernel stops the whole machine (`100% of segments limit (BAD)`), while the free memory and the swap still look
ordinary. DevKit reads how much of that room is taken: `vm.compressor.segment.total` of `vm.compressor.segment.limit`,
without root (`system/compressor-segments.ts`).

| Taken | What happens |
|---|---|
| from 40% | a new run waits while another one works |
| below 30% | new runs start again |
| from 60% | nobody starts, the only run and one out of turn included, and the newest run is stopped |

- **Why two figures for the wait.** The share falls slowly after the work that raised it. At one figure the runs would
  start and wait by turns. What holds is kept for all runs in `run-places/compressor.json` of the queue.
- **Who is stopped.** The newest run that holds a place, whatever place that is. Each run looks once a second
  (`node/run-compressor-guard.ts`) and stops only itself, so its own output says why. The next one is stopped only when
  the share is still at 60% ten seconds later. A newer run of an earlier DevKit, which does not look, is passed over
  after the same time.
- **How it ends.** Everything the run started is ended, usually with code 137, and this line says it:

  ```text
  run-compressed-memory-exhausted: the run was stopped, because it is the newest one and the machine is about to run out of compressed memory: 60.4% of the room for compressed memory is taken, and at 100% macOS stops; from 60.0% no run starts and the newest one is stopped. Its work did not fail: start it again when the machine has room
  ```

  The history keeps it as `aborted`, not as `failed`: it says nothing of the files it ran on.
- **What is kept.** The run history has `compressedMemory` with the share as the run got its place, the most while it
  worked, and `stoppedAt` when it was stopped. The record of a run that goes on is written anew every five seconds, so
  after a crash of the machine a recent one is usually there.
- **`devkit queue`** shows the share whether anybody waits or not, and `readNodeQueue()` has it as
  `compressor: { status: 'measured', share, starts }`. `starts` is `any`, `beside-none` or `none`. A reader is shown a
  reading up to five seconds old.
- **Without the figure** nothing changes: on Linux, and on a Mac whose kernel does not say it, the queue shows that
  there is no measure (`status: 'absent'`). One that could not be read is `unmeasured`, is said once and holds nobody.
- **What it does not do.** Work outside the queue is left alone, and it can fill that room by itself. The queue only
  does not add to it.

### Built-in `bun test` file sharding (`--shards <N|auto>`)

`devkit run --shards <N|auto>` splits a `bun test` command
across `N` concurrent child processes inside one admitted run place (or `--observe-only` named
run). Valid values are `auto` or integers `1..32`; `--shards` is mutually exclusive with `--plan`
and `--attempts`, requires a `bun test` command (`bun` basename or `process.execPath` followed by
`test`), and refuses conflicting child flags before an inner `--` (`--shard`, `--timings`,
`--update-timings`, `--parallel`, `--reporter=junit` / `--reporter junit`, `--reporter-outfile`,
`--coverage`, `--coverage-reporter`, `--coverage-dir`, `--watch`) with usage exit `64`.

When `--shards auto` is requested (`packages/sdk/release/src/node/bun-test-shard-count.ts`), shard
count is bounded by what one shard weighs and what the run may hold:

- one shard weighs what `--shard-memory-mb <mib>` declares; otherwise what the last run of the same
  command in the same directory measured for its heaviest shard, times 1.25 and at least 256 MiB;
  otherwise an assumed 2048 MiB until a run has measured it. The heaviest shard decides, so a shard
  whose tests start compilers or pack an install sizes the whole run;
- on Linux cgroup-bounded or held scopes: `min(max(1, floor(cpuPercent / 100)), floor((memoryLimitMb - 256) / shardMb))`, where `memoryLimitMb` is the tightest positive limit among `--memory-mb`, the granted envelope memory, and cgroup `memory.max` (`packages/sdk/src/cgroup-memory-limit.ts`), and 256 MiB stays with the runner that starts the shards;
- on macOS or unmanaged hosts with no memory/CPU envelope: `min(max(1, floor(os.availableParallelism() * 0.5)), 8)`, divided by `concurrentRuns` when a `node-run-queue/v1` policy admits more than one concurrent run (never reading `os.freemem()`);
- inside a parallel step wave: divided by `DEVKIT_WAVE_CONCURRENCY` (floor `1`) to prevent cross-task memory exhaustion, then capped to `1..8`;
- after a measured run that did not finish (killed for memory, interrupted): below that run's count;
- `--max-shards <N>` (`1..32`, with `auto` only) is the most the project lets run beside each other,
  for a suite whose tests get in each other's way on one disk or loopback before the machine is full.

The decision is printed before the shards start, with its numbers:
`→ shards: 4 (envelope 9216 MiB, per shard 2048 MiB assumed until a run measures it)`.

No run starts more shards than it has test files, `auto` or `N`: a shard past the last file has
nothing to run and still pays a `bun test` start. The files are counted before the shards start
(`packages/sdk/release/src/node/bun-test-files.ts`) the way Bun discovers them: a `./`, `../` or
`/` argument names a file or a directory, any other argument is a substring of the relative path,
`node_modules` and hidden directories are passed over, and `pathIgnorePatterns` is followed. A
count Bun's own would differ from (`--changed`, `--cwd`, `--config`, a `[test] root`, a flag it
does not know) is not taken, and the count stays as it was. The decision line ends with the files
(`…, 2 test files)`), and a bounded `--shards N` says `→ shards: 2 (4 requested, 2 test files)`.

A test file that measures time or a disk is green by itself and red beside the other shards.
`--alone <test file>`, once for each such file, keeps it out of them
(`packages/sdk/release/src/node/bun-test-alone.ts`):

```bash
devkit run --label <project>-tests --kind test --shards auto --max-shards 6 \
  --alone test/disk-window.test.ts --alone test/deadline.test.ts -- bun test --timeout 20000
```

- the files run after the last shard has ended, in one process, one after another, also when a shard
  is red: one run says everything that is red. The run waits for nobody else on the machine;
- a path that is no test file is refused with `run-alone-file-missing`, because a name with a typo
  would keep nothing away. A file this command does not run is passed over, so one list serves the
  whole suite and a run of one folder;
- the shards are given the rest by name, so the files must be countable, and a command whose files
  are not is refused with `run-alone-files-unknown`;
- a run of one process runs its files one after another already, and there the option changes nothing.


Every sharded run measures its shards (`packages/sdk/release/src/node/bun-test-shard-memory.ts`).
The resident memory of each shard's process tree (the `bun test` process and every process
under it by parent, including what its tests start in groups of their own) is read from `/proc`
when the shard starts and every second.
The peaks are written to `$XDG_CACHE_HOME/stitchdevkit/bun-test-shard-memory/<key>.json` beside the
timings cache as they grow, marked unfinished, and once more, complete, when the shards have
reported. A run the kernel killed therefore still leaves what it measured up to the kill.

A failed run in a scope this process opened is asked of the scope's journal
(`packages/sdk/release/src/node/run-scope-memory.ts`), on the plain and the sharded path alike.
The kernel kills one process of a scope over its `MemoryMax`, systemd stops the rest, and the
command's exit code (often `143`) says nothing more. When the journal holds `Failed with result
'oom-kill'` for the unit, the run says so on stderr and keeps the command's exit code:
`run-memory-exceeded: <unit> was stopped by systemd after the kernel killed a process of it for
memory (oom-kill); peak <n> MiB, envelope <n> MiB`. The peak is the `memory peak` systemd writes
when the unit ends; a scope ended without that line reached its envelope, which is said. A journal
that cannot be read is said as unknown, never as "not memory".

On Linux nodes where `withNodeRunPlace` grants a `systemd-run` scope wrapper, `devkit run`
re-enters itself once inside that wrapper (`packages/sdk/release/src/node/run-scope-reentry.ts`)
so every shard shares one systemd scope unit without unit-name collisions. Admitted runs also wrap
shard execution in `watchOutsideQueue()` once the run starts. All shards share one run scratch root
(`acquireRunScratch({ prefix: 'devkit-bun-shards', handleSignals: false })`) with an isolated
`0700` temporary directory (`TMPDIR`, `TEMP`, `TMP`) per shard, run through `runFiniteCommand` with
`group: 'own'`, `descendants: 'terminate-after-leader'`, streaming output (`output: { stream }`,
no `maxBytes`), and one shared `SIGINT`/`SIGTERM`/`SIGHUP` handler; scratch is released only after
all shards settle.

For `N > 1`, each shard runs with `--shard=i/N --timings=<scratch>/shard-i-timings.json
[--timings=<cache>] --update-timings` injected right after `test`. The out-of-tree timings cache
(`packages/sdk/release/src/node/bun-test-timings.ts`) lives at
`$XDG_CACHE_HOME/stitchdevkit/bun-test-timings/<sha256(realpath(cwd))>.json` (falling back to
`$HOME/.cache`), is disabled with a warning if its canonical path lands inside `cwd` or an
enclosing Git worktree, uses `0700` directory / `0600` atomic file modes, is validated with Zod
before being passed as the read-only second `--timings` input, and merges only clean passing
shards (capped at 10 000 entries) without ever failing a green test run on cache I/O errors.
Shard summaries are parsed solely by `packages/sdk/release/src/foreign-text/bun-test.ts`: a run
exits `0` only when every shard exits `0` without a signal, emits a `Ran <N> test(s) across <M>
file(s).` summary (catching early `process.exit(0)` in `--preload`), reports zero failures and
errors, and runs at least one file unless `--pass-with-no-tests` is passed.

Each shard prints Bun's summary of its own files, so the run ends with one of the whole in the same
words (` <N> pass`, ` <N> fail`, ` <N> expect() calls`, `Ran <N> tests across <M> files.`): whoever
reads the last summary of the output reads the suite. It is not printed when a process ended without
its counts, because a sum without them would read as green.

A stopped run stops its shards, and a run killed with `SIGKILL` takes them with it: the shards, the
one process of `--shards 1`, the files of `--alone` and what their tests started.

- Every `bun test` process runs under a guard of StitchKit (`ownerLoss: 'terminate'`), which leads its
  group and ends it when the kernel closes the channel to the killed run.
- In a scope the run starts DevKit once more, and the shards belong to that second process. It is told
  the process id of the first one (`packages/sdk/release/src/node/run-launcher.ts`), looks once a
  second whether that is still its parent, and stops its shards when it is not.
- A process that a test put into a session of its own (`detached: true`) is left alone.
- While the run lives, a test about a process that outlives its parent behaves as under a plain
  `bun test`. `--no-orphans` of Bun would change that, because Bun hands it to every Bun process a test
  starts, so the run does not add it.

Another command of `devkit run` shares the terminal and the process group of its caller. It has no
guard and goes on when only `devkit run` itself is killed.

### Parallel waves in `run-step-plan/v1` (`wave` and `maxConcurrency`)

A declarative `run-step-plan/v1` document (`packages/sdk/release/src/node/run-step-plan.ts`)
accepts optional top-level `maxConcurrency` (`1..32`) and optional per-step `wave` (`1..1000`).
Step names must be unique; either every step declares `wave` in non-decreasing order or none do
(preserving sequential default waves `1..N`). Waves are normalized to contiguous `1..W` for
`run-progress/v1` and executed wave by wave via `packages/sdk/src/wave-runner.ts`:

- a single-step wave executes directly through `runTerminalCommand`;
- a multi-step wave runs up to `maxConcurrency` steps concurrently via `runFiniteCommand`
  (`group: 'own'`, `descendants: 'terminate-after-leader'`, prefixed streaming output with a
  64 KiB incomplete-line cap, propagating `DEVKIT_WAVE_CONCURRENCY`), cancels siblings fail-fast
  on the first step failure (recording cancelled siblings as `'skipped'`), waits for all in-flight
  processes to settle before finishing `run-progress/v1`, and returns the first failing step's
  exit code;
- on Linux nodes with a granted scope wrapper, a plan of more than one step materializes its
  JSON to a `0600` scratch file (`withRunScratch(..., { handleSignals: false })`) and re-enters
  `devkit run` once inside the scope via `buildScopeReentryArgv` so all steps share the
  single scope unit, its memory limit and its time limit. A step never opens the unit again: systemd refuses
  the name of a unit that ended until it has forgotten it;
- `devkit run --plan` forwards `--task` into admission and wraps non-`--observe-only` runs in
  `watchOutsideQueue()`.

### A long wait is not passed for ever

The setting `priorities` puts the higher priority first, and priorities alone starve: while the first
project keeps arriving, a run of any other ends on its own wait limit. A waiter that has stood
`RUN_WAITER_AGING_SECONDS` (30 minutes) takes the highest priority of the settings, so it stands behind
the runs that waited longer and ahead of everyone who came later. The entry itself is rewritten by
the admission that reads the line (`settleRunLine`), because every DevKit installed on the node
orders the line by what the file says; a rule kept in one version's code would give two versions
two heads of one line.

### Put a project or one run first for a time

`priorities` is the standing order of the projects. It is read when a run begins to wait,
so it moves nobody who waits already, and an aged run stands before every priority it can name. For
«this one first, now» there is a raise:

```bash
devkit queue                      # who holds a place, who waits, what is raised
devkit queue raise --project app-alpha --for 2h --reason "its release goes out today"
devkit queue raise --run 41237 --for 30m --reason "the fix is waited for" --source "message 12"
devkit queue lower --project app-alpha
```

- **What it covers.** A project: its waiting runs and every run that comes before the time is over.
  A run, named by its PID or its id in the line: that run alone, before a raised project.
- **What it passes.** Everyone, aged runs included. A run that holds a place keeps it: a raise gives
  the next free place, never a taken one.
- **How it ends.** By itself at `until` (a day at most), or with `lower`. Every run it covered goes
  back to the priority it had. Raised again, a target takes the new reason and the new time.
- **What it says.** `--reason` and `--for` are required. An agent also names in `--source` the message
  or recording that asked for it (`run-raise-source-required`): the machine cannot check the word, so
  it keeps where to check it. `--actor human:<name>` says who, for a program that acts for a person.
- **What it costs the others.** Nothing of their own wait: while a raised run stands in the line or
  holds a place, the time is added to the wait of every run that is not raised, and `waitSeconds` in
  the line grows with it. A run started with no wait is refused at once as before.

Raises live in `run-raises.json` beside the queue (`run-raises/v1`, `run/run-raises.ts`), written under
the same lock. `run-queue.json` keeps its form, because older versions on the machine read it strictly:
a raise writes `priority` 200 for a project and 300 for one run into the entries it covers, numbers
`priorities` cannot name, and keeps the earlier one in `lifted`. So an older version obeys a
raise without knowing of it. Only this version ends one in the file: on a machine where no run of this
version waits or asks for a place, a covered entry keeps its number until one does.

A program does the same with the node command `node-run-queue raise|lower … --json`
(`node-run-raise/v1`). `readNodeQueue()` gives each waiter its `waitId`, each holder and waiter `raised`
(the raise with its reason, source, actor and time, or `null`), and `raises`, everything raised now;
the node snapshot carries `waitId`, `project` and `raised` in its runs.

### A delivery goes first

A delivery opened with `devkit delivery start <product> --first` puts the runs that name it before everybody nobody
raised by word ([delivery-stages.md](./delivery-stages.md#going-first)). The order is then:

1. what a person raised: a run by name or out of turn, then a project;
2. one run of others that waited longer than the limit, when it is its turn;
3. the runs of the delivery, the short ones first;
4. everybody else in the order they have without a delivery.

- **The limit** is the setting `delivery-wait-limit`, in minutes, 20 unless set. The run that waited longest takes the
  next place, once, and then it is the turn of the delivery again. So a run waits no longer than the limit and the
  release after it, and longer only while others over the limit are before it.
- **Whose turn it is** is kept for the common place and for each resource apart. A run that waits for a compiler does
  not lose its turn to one that took a place. A run that gave its place back before it began took no turn.
- **The place of short runs** has no order of its own. While a short run of a delivery waits, that place goes to it
  first, or to a short run over the limit.
- **The right** is asked of the delivery each time a place is given, so the end of the delivery ends it for the runs that
  wait already.

`devkit queue` says of a run `goes first for the delivery of app to laptop`, and of one it passed
`behind the delivery of app to laptop: from <instant> it goes before the next run of it`. In JSON these are
`goesFirstFor` and `behindDelivery` with `until`; a run that names deliveries has their ids in `deliveries`.

Whose turn it is lies in `run-delivery-turn.json` beside the line. An older DevKit orders the line by priority alone,
so while a delivery goes first the run that is next has the highest one in `run-queue.json`, and `next` keeps its own.
An older run still takes the place of short runs without asking whose turn it is.

### One quality check of a tree

`devkit quality check` takes its place by itself (`node/quality-check-run.ts`), as the run `quality-check` of the kind
`quality`. Once it is known to be short it goes to the short place and does not wait for a suite.

Whoever asks while the same tree is being checked waits for that check and gets its lines, its counts and its exit code.
The tree is the same when these are: the files Git lists with their content, the index, HEAD, the arguments and the
version of DevKit. They are compared before the check, after it, and when the answer is taken.

| Case | What happens |
|---|---|
| the tree was edited during the check | whoever ran it gets the answer; the others check again |
| the check had ended before the question | the tree is checked: no answer is kept for later |
| the check was killed or interrupted | the next one that waits checks; Ctrl-C ends a check with 130, not as a red one |
| the check is started inside a gate or another run | it starts at once, without a place and without waiting |
| the folder is not in Git | it is checked, and nothing is shared |

Answers are shared by the runs of one account, in `quality-check` of its DevKit cache folder.

### Short runs do not wait for long ones

A run known to be short goes before the long ones, and one place beside the ordinary ones is kept for such
runs, so a build of two minutes does not stand for an hour behind checks of half an hour. Nothing is asked of
the command: no option calls a run short, its finished runs do (`run/short-place.ts`).

**Which run is short.** One that takes up to 3 minutes:

- *By its command*, compared by the digest of the arguments: most of its last 10 runs were inside the limit. One
  passed run is enough. A run that failed inside the limit is not counted, so a check stays short while its errors
  are mended. One that went over it is, whatever its end.
- *By its label*, while no run of the command has passed. A path or a digest in the arguments makes a new command
  each time. Most of the last 10 runs of the label have to be short, and at least 3 runs of it passed. A command
  that only failed is answered for by its label too, until 3 of its runs went over the limit: one failure on a
  loaded machine does not outweigh what the label knows.
- A command nobody has seen pass, under a label nobody ran, waits in turn once. The next time it is known.
- One label may cover a quick check and a long one. The long one is known by its own runs from the second time on.

Most of them and not all, because a loaded machine slows a run of one minute to four, and that is when the place
is needed. A wrong guess costs three minutes of the short place: then the run counts as a long one.

**Before whom it goes** (`run/run-line-order.ts`). A free ordinary place is given in this order:

1. a run raised by its own name;
2. short runs, before a raised project too: a raise orders the long runs;
3. the others: the higher priority, then the run that has waited half an hour, then the one that usually takes less,
   then the earlier.

Three short runs at most take an ordinary place before the long run that is next. Then it is its turn, so a long
run is held back by minutes, however many short ones come. The shorter of two equal long runs passes the longer
one only during the first half hour of its wait.

**The place beside the ordinary ones:**

- It is asked for when no ordinary place is to be had: all are held, or the free one is another run's.
- The setting `short-places` is their number, 1 unless set. With 0 short runs wait in turn like the others.
- A run that keeps the processors busy takes none (`heavyShortRun`, `node/known-run.ts`): one whose last 10 measured runs
  took 1.5 processors or more on average (the setting `short-place-cores`, 0 asks nothing), or more than one when it names a
  resource with `--needs`. The place is one more than the machine was given, and a third compiler there slows the
  two runs beside it. Such a run keeps its turn before the long ones, and its refusal says why it waits.
- A run that outlasts 3 minutes there is a long one from then on. It is counted as a holder of an ordinary place,
  so the next free one is not given away, and the short runs have their place again once the machine is back to
  its number of runs. `devkit queue` counts it among the held places, says `counted as a long one` of it, and
  takes it into the time it gives the waiting runs.
- It starts when [the machine has room for it](#no-run-starts-on-an-overloaded-machine), and says what it waits for.
- On a node with budgets that need is what it is counted at beside the promises of the holders (`promisedBudget`,
  `node/known-run.ts`), in an ordinary place too, so a stand is stopped only when the need itself does not fit. In
  the short place no stand is stopped at all. The limit of its scope stays the whole budget: a run that needs more
  this time is not killed for what its last runs took.

**How long it takes.** `devkit queue` says of every run how long it usually takes and of every waiting one in about
how long it starts:

```text
run places: 2 of 2 held
  runs   product-gate (product), PID 4101, since …, usually 28 min 10 s
  runs   lint (app-alpha), PID 4188, since …, usually 41.0 s, in the short place
   1.    app-build (app-beta), PID 4190, since …, usually 1 min 20 s, short, starts in about 12.0 s, waits up to 7200 s
   2.    app-check (app-beta), PID 4207, since …, usually 6 min 4 s, long: 9 of the last 10 runs of this command took over 3 min, …
```

A run that goes as a long one says why, so nobody has to guess what keeps a check of a minute among them.

The usual time is the median of the last 20 passed runs of the command, or of the label in this repository while the
command is new.
The start is counted from those times; it is left out where a run nobody knows the length of stands in between.
`readNodeQueue()` gives `usualMs` of each holder and waiter, `short`, `whyLong`, `expectedWaitMs` and `earlierDevkit` of each
waiter and `shortPlaces` of the node; the node snapshot carries the same.

`shortPlace` says of a holder, of a run in the node snapshot and of a finished run in the history that it had the
short place. What is known of a waiting run lies in `run-places/expected-<id>.json` (`run-expected/v1`), and the
holders of the short place in `run-short-place.json` (`run-short-place/v1`).

**Whose rules.** The line is one for the machine, so its rules are those of the DevKit installed on the machine.
`devkit run` and `devkit queue` of a project (`bun run`, `bun x`) find that one on `PATH` behind `node_modules/.bin`
and become it, in the same process. The project keeps the command when the machine has no `devkit`, when the
machine's release is older than the project's, and inside a run that has its place already
(`becomeMachineRunLine`, `cli/compiled-delegation.ts`).

A project whose own DevKit is older than 0.334.0 does not do that yet: its runs wait by priority and arrival, get no
short place, and count a run in it as one more holder. `devkit queue` marks them with `by the rules of an earlier
DevKit` (`earlierDevkit` of the waiter), and an update of the project's `stitchdevkit` ends it. A free place never
stands empty between the two orders, because such a run is never put before the short ones.

### Start a run out of turn

A raise gives the next free place. When every place is taken for half an hour and the person the machine
belongs to says «now», the run starts beside the holders:

```bash
devkit run --label app-alpha-install --kind build --memory-mb 6000 \
  --out-of-turn "please do everything it needs right now, out of turn" --source "message 12" -- ./install.sh
```

- **What it does.** The run passes the line and, with every place taken, starts as the one run above
  `concurrentRuns`. The runs that hold places go on.
- **What it needs.** The words and, in `--source`, the message or recording they are in; without either
  nothing starts (`run-out-of-turn-words-required`, `run-out-of-turn-source-required`). The machine cannot
  check that the word was given, so it keeps where to check it.
- **A word covers the job.** The first run binds it to its project, and for 8 hours
  (`WORD_OF_A_JOB_SECONDS`) every run of that project may start by the same `--source`: the build, its
  check, the repeat of a red one. They go one at a time; the next waits (`run-out-of-turn-busy`) and
  holds nobody back. Another project is refused (`run-out-of-turn-other-project`), and so is a run after
  the time (`run-out-of-turn-expired`).
- **A word said of one run** is given with `--once`: a second run by it is refused for good
  (`run-out-of-turn-spent`). A run of no project has its word for one run too. A run that waited and never
  started leaves the word as it was.
- **One run above the number.** With one there already, the next word stands first in the line, before
  raised and aged runs, and takes the first place that opens.
- **Memory is asked as ever.** Short of it, the run stands first in the line, says the numbers, and starts
  as soon as it fits. On a node with budgets the holders keep the rest of theirs, so a smaller
  `--memory-mb` starts sooner. A node without budgets does not know what a run needs, and
  `--memory-mb` is required there (`run-out-of-turn-memory-unknown`).
- **What it costs the others.** Their wait grows by the time such a run is on the node, as behind a raise.

`--attempts` and `--observe-only` do not go with it: the first is several runs, the second takes no place.
A wait (`--kind wait`) takes no place either.

The words are seen where the run is: `devkit queue`, `outOfTurn` of a holder in `readNodeQueue()` and in the
runs of the node snapshot, `raised` of one that still waits, and `outOfTurn` of the finished run in
`devkit run history`. They are kept in `run-out-of-turn.json` beside the queue (`run-out-of-turn/v1`,
`run/run-out-of-turn.ts`). An older version on the machine counts such a run as one more holder and admits
nobody until the number is under the limit again.

### A full disk refuses the run, and build directories have a quota

A node names how full its disk may get in the setting `free-disk`, and the quota of a build directory
whose project names none in `build-directory-quota`. A heavy run started on a
filesystem with less free space is refused before it stands in the line
(`run-disk-guard-refused`), and the refusal names the threshold, the free space and the largest
build directories the node knows, by project.

Before it refuses, the run gives back what its own dead runs left, when its caller says how
(`withNodeRunPlace`'s `reclaim`), and the disk is asked again. A run the OOM killer stopped removed
nothing, and its scratch is otherwise swept only by the next run of its prefix as it takes its
own (`acquireRunScratch`), which the guard would not let start: one killed gate kept every later
gate refused. The gate sweeps the dead `gates` workspaces of its account
(`sweepDeadRunScratch`, `scripts/gates.ts`) and prints what it swept.

When that was not enough, the node frees what builds write again (`reclaimNodeDisk`,
`packages/sdk/release/src/node/disk-reclaim.ts`), prints every directory it removed with its size,
and the disk is asked once more. The refusal is what is left when nothing of the kind is there. The
same function runs on every `node-dev-stand sweep`, so a disk is usually refilled before a run meets
it:

| Free space | What goes |
|---|---|
| three times `free-disk` or more | what Next.js left in stopped stands, not written for a day ([dev-stands.md](./dev-stands.md#what-nextjs-left-in-a-stopped-stand)) |
| under three times `free-disk` | the same directories, not written for 30 minutes |
| under `free-disk`, where runs are refused | also the oldest entries of the declared build directories, within their quota too, until twice `free-disk` is free |

The steps follow from `free-disk` and are no setting of their own. A running or pinned stand, a project with a run in progress, an entry written in the
last 30 minutes and every directory nobody declared stay as they are. A cleanup that fails is said
and stops nothing.

A project names the directories its builds fill in `.devkit/build-directories.json`
(`devkit-build-directories/v1`: `directories: [{ path, quotaGb? }]`, paths inside the project); a
directory without its own quota takes the node's, else 20 GiB. The run that finishes measures them
while it still holds its place and brings each back under its quota by removing whole entries of
the directory, ordering entries by the most recent modification anywhere inside each entry's
subtree (without following symlinks or crossing filesystem mounts) rather than only the top-level
directory's own `mtime`: an entry is the unit a build tool keeps apart, and a build that writes
deep inside an existing output tree stays newer than untouched caches. If scanning entry ages
exceeds its time budget, eviction fails closed for that directory; unreadable entries are left
untouched and named alongside the removed entry names in the report line. When another run of the
same project holds a place nothing is removed, because its build is writing there; that question is
asked again before every removal, since scanning a large directory takes minutes. An entry last
written within the last 30 minutes (`FRESH_BUILD_ENTRY_MS`) is never removed: it is the product of a
build that just finished, usually the one whose run is measuring. A directory that stays over its
quota because of a fresh entry, a run that took a place or an unreadable entry is said so in the
report line, with the entries named, instead of being trimmed further. The sizes go to
the node's record (`<stateRoot>/build-directories/`), which is what the refusal reads. A node
without the file refuses nothing; a project without a declaration has nothing measured.

A declared path that is a link is followed (`resolveBuildDirectory`): a native build that keeps its
output outside the checkout — a Rust `target` linked to `~/.cache/<project>-target.noindex` — is
measured and trimmed where it is. The directory the link reaches must be inside the project or
strictly below a user cache root (`$XDG_CACHE_HOME` or `~/.cache`, and `~/Library/Caches`); a link
to `/`, to the home directory, to a cache root itself or anywhere else is reported as
`build-directory-outside-allowed-roots` and nothing there is measured or removed.

The DevKit gate stands in the same line: `bun run gates` waits by default, `DEVKIT_GATE_WAIT_SECONDS=<seconds>`
names another limit and `0` refuses at once. `devkit verify --gate` is heavy work too, but reusing a run
already recorded for the tree is not: outside a run place it first decides, reading only the tree,
the attestation and the runtime probe, whether that run still stands, and answers `"gates": "reused"`
without waiting. Only a gate that has to run says why (`devkit verify: the gate runs: <reason>`) and
runs itself again through `devkit run --label gate`, so it stands in the line, decides again under
the gate lock once it is admitted, and the stages it starts find the place held. A release of this repository takes the
node's place through its `gates` stage, which is `bun run gates`: the place is held for the gate run,
and the stages handed to the gate account are told the place they are in (`DEVKIT_NODE_RUN` across the
gate account's empty environment) and take no second one.

### One session starts the runs of a batch

Several sessions write in one repository, and each of them used to check the whole of it. In 13 hours
the sessions of one such repository started 540 runs with a place, and one of the 540 was started by the session that
led the work. While a batch is open, one session starts what takes a place:

```bash
devkit batch open --stop-at 2026-01-31T18:00:00+02:00 --open-to-all types --list check-everything
devkit batch check --until 2026-01-31T21:00:00+02:00   # the common checks begin
devkit batch show
devkit batch close
```

- **Its lead** is the session that opened it, or `--lead <address>`. Helpers a session starts run under its address and
  count as it. A person in a terminal is let through.
- **Any other session** is refused before it enters the line, with `run-batch-lead-only`. The repository decides and not
  the folder, so a copy of the tree is refused too. A run that waited already leaves the line. A run without a place goes
  as always, and so does a label given with `--open-to-all`.
- **A second run of the same label** is refused while the first one waits (`run-batch-same-run-waits`): that one
  reads the sources when it starts.
- **`--stop-at`** is when writing stops. It is shown, and changes nothing by itself.
- **After `devkit batch check`** the runs of the batch go first. Heavy runs of other projects wait and are told for what
  and until when (`run-batch-checks`). A run or project a person [put first](#put-a-project-or-one-run-first-for-a-time), a
  run out of turn and a [short one](#short-runs-do-not-wait-for-long-ones) do not wait. The others go on 10 minutes
  after the last run of the batch, until its next one.
- **Who may change it:** its lead or a person. Another session names the message of the person with `--source`.

The batches lie in `run-batches.json` of the queue and are answered as `batches` by `devkit queue --json`. A file that
cannot be read refuses the run by name and is never taken for «no batch».

What an agent starts without a place is asked for by the program it works in. `devkit run guard` reads the
hook of Claude Code for a command of the shell (`PreToolUse`) and refuses a bare `tsc` or `tsgo`, with exit code 2, in a
tree that has `scripts/typecheck.ts`; it names that command:

```json
{ "hooks": { "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "devkit run guard" }] }] } }
```

The checks a task still owes go into [one list](./task-cards.md#one-list-of-checks-for-a-batch).

### Heavy work outside the queue is seen and refused

The queue counts what entered it. Work started beside it takes the same cores, and a run in the queue
meets it only as its own timeouts: measured on a shared node, a gate failed on a native test's 10 s
timeout while the session that started it ran thirty repetitions of another test and a probe over
46 files outside the queue, unseen by the gate and by the queue.

The node declares what counts as heavy in the setting `outside-queue`:

```bash
devkit settings outside-queue --value '{ "cpuPercent": 200, "windowSeconds": 5 }' --why "…"
```

On Linux `measureOutsideQueue` reads `cpu.stat` of every populated cgroup twice, a window apart: an agent
session, a service and a login each have their own. A cgroup outside the queue at or above
`cpuPercent` over the window (or `memoryMb`, when declared) is named with its CPU, memory and busiest
processes (PID, CPU, command line). Run scopes (`devkit-run-*.scope` in the placement slice) and the
build slices DevKit opens for runs (`devkitbuild*.slice`) are the queue and are left out, and so is a
cgroup the node names in `exemptCgroups` (path prefixes): its DEV stands, which run admission already
pauses for memory, are residents of the node rather than work started beside the queue.

A node whose queue has no cgroups (macOS) is measured by its process table (`measureBuildsOutsideQueue`), read once a second over the
window, so a compiler that starts and ends inside it is counted. Only builds and test runs are named
there: Swift, Xcode, Clang, Cargo, Gradle, Go, Next, Vite, TypeScript and the bundlers, `bun build` and
`bun test`. With no cgroup to tell them apart, a browser or a video call would stand in the report for
ever. One entry is one build: the command that started it (`build.pid`, `build.command`, the script above
the compiler) with the CPU of everything under it. What a holder of a run place started is the queue.
Watchers and language servers (`--watch`, `--lsp`) are residents and pass.
A build is judged by the CPU it asked for: while the load average is above the number of cores,
`cpuPercent` goes down by the same factor, because each process gets only its share. A Swift build of one
module keeps one or two cores busy, so `100` is a useful threshold there.
A Gradle or Kotlin daemon belongs to no build's process tree, because an earlier build started it: its work
is the queue's while every Gradle client that asks holds a run place, and is named otherwise.
On a Mac the table is asked of the kernel in the same process: `libproc` for the tree, the time and the footprint, `KERN_PROCARGS2`
for the command lines. macOS shows neither the time nor the arguments of another account to anybody but root, so a
reading that meets a program of another account that may be a build is taken from `ps`, which runs as root.

Every entry names its `project` (the passport of the directory the work runs in) and that `directory`, or
`null`. Three places say what was found:

- `bun run status`: the line `outside the queue`, red while something is named;
- `apps doctor --json`: `outsideQueue` (`measured` with its entries, `not-declared` with what is `missing`, or `unreadable`
  with the reason); the doctor is `degraded` while an entry is named;
- `devkit run`: it measures a window as its command starts and then one in six, because a window reads every process of the
  machine, and at the end prints
  `→ outside the queue while this ran, heavy work held no run place:` with each cgroup at its
  busiest. A run inside another run's place leaves it to the outer one. When no window could be read it
  prints why instead; the run itself is not failed by it.

Refused: in this repository a whole `bun test` (no file, directory or filter named) on a node with a
run policy starts only inside a run place; outside one the test preload exits 75 with
`test-suite-outside-the-queue`. Settings that are there and cannot be read (not JSON, a value of another form, `EACCES`) leave whether the node queues the suite
unknown, not "no queue": the preload refuses the same runs with `test-run-policy-unreadable`, naming the
file and the cause. A named file is not refused either way.
The heavy package scripts (`test`, `check`, `test:workspaces`,
`test:conformance`, `test:runtime-generations`, `test:native`) take their place through `devkit run`,
and `devkit doctor --run-queue` flags a project's heavy script that does not.

An experiment that loads the node (repetitions of a test, a probe over many files) is a run like any
other: `devkit run --label <name> --kind test -- <command>`. It has no kind of its own: a place
record is read by every DevKit installed on the node, and a kind an older reader does not know would
make it refuse the record.

### A gate whose stages take their own places

Use `--observe-only` around a coordinator when the stages manage their own admission. To wait for something that
happens elsewhere, use [`--kind wait`](#waiting-for-something-that-happens-elsewhere). `--observe-only` registers
one named run before preparation and keeps its ID through every stage and the gaps between stages.

```bash
devkit run --observe-only --label project-gate -- \
  sh -c 'bun run prepare && exec bun run gate:steps "$@"' --
```

On a node with an envelope, a coordinator launched outside an admitted scope leaves the node's
places and budget available to its stages. Each stage asks for its own resources as usual, including
the full budget of a place. A coordinator started inside an existing scope inherits that scope.
`--wait` applies to runs that request a place. Combining it with `--observe-only` is a usage error.
In both modes a SIGTERM or SIGHUP to `devkit run` stops the command and returns `128 + n`
(143, 129), as a shell reports it.

Read the coordinator through `readNodeNamedRuns()`. Read the stage's place or queue position from
the admission registry. The two readers describe different lifetimes of the same gate.

### Local observation without an envelope

Place `devkit run --label project-gate --kind gate -- bun run gate:steps` around the entry point that
owns all stages. In TypeScript the `unmanaged` callback of `withNodeRunPlace` owns the same
lifetime. Run each subprocess with the callback’s `environment` (for example, pass it to
`runNodeRunCommand`) so a nested DevKit invocation can associate its stage with the parent.
Calls nested in the same async callback carry the association automatically. Independent runs
have separate IDs even if their labels match. The nearest `.passport.json` provides the project
key. The CLI also takes `--project <id>` and the API accepts `projectId` for an explicit key.

`readNodeNamedRuns()` from `stitchdevkit/release/run-observation` samples the current OS account’s
registry. A run carries `id`, `parentId`, `label`, `projectId`, `startedAt` and its owner `pid`.
`parentId` is `null` for a top-level run and `projectId` is `null` when no project is declared or the
nearest `.passport.json` is unreadable (a link, an empty or oversized file).
Writers and readers use the same account home from the OS account database (`getpwuid_r`), whatever
`HOME` the process has, so a release gate, a service manager and `sudo -u` name the same registry.
A run whose inherited `DEVKIT_NAMED_RUN` is malformed, no longer registered or ended runs
unobserved rather than as an unrelated root, and says so: `→ named run observation skipped: …`. An exclusive kernel
lock lives with the command or callback. Each sample verifies that lock and the current process
instance, and includes children while their recorded parent chain lives. Closing the lock ends
observation even if filesystem cleanup fails. A later run can reclaim abandoned records.
The reader returns `status: 'ok'` with `runs: []` when nothing is registered and live. A read
failure returns `status: 'unavailable'` with a `reason`. The snapshot contains no argv, working
directory, environment or resource budget. An observation failure is reported separately from
the outcome of the command.

### One line for the node, in the order the place is given

A waiting run writes itself beside the holders' registry: `run-queue.json` in the same directory as
`run-admissions.json` (`policy.admissionRoot` or the node's state root), under the same
`run-admissions` lock (`run/admission-queue.ts`, `run/admission-lock.ts`). Each waiting process also
holds an `O_CLOEXEC` kernel `flock` lease at `run-places/waiter-lease-<waitId>.lock` (mirroring the
holder lease `run-places/lease-<admissionId>.lock`) so liveness checks prove living or
`SIGKILL`-terminated holders and waiters in a single non-blocking `flock` syscall without spawning
external process probes under the lock. For entries written without a kernel lease, `admitRun` and
`enterRunQueue` pre-probe liveness in parallel outside `run-admissions.lock`, keeping exclusive lock
hold times to a few milliseconds even with a deep queue. The record appears at the
first refusal the run waits out and is removed on any outcome of the wait. The line is also the order
of admission: a free place goes to the first living waiter
([the order](#short-runs-do-not-wait-for-long-ones)), and any other run, a newcomer included, is refused as
`run-admission-queued` naming who is first, however free the place is. So a run that waited an hour
is not passed by one that asked a second before it asks again.

A waiting run asks again as soon as the holders or the line change: it watches both files, and whoever leaves a place
writes them. It also asks every five seconds, because half of what it waits for announces nothing: memory, disk and
load of the node, a place whose holder was killed, and a lock another program holds. That ask is also how the
[sleepers](#a-waiting-run-sleeps-without-its-program) know that somebody is awake.

```json
{
  "schema": "run-queue/v1",
  "waiters": [
    {
      "waitId": "<uuid>",
      "pid": 1234,
      "label": "<project>-<run>",
      "waitingSince": "2026-11-28T00:00:00.000Z",
      "waitSeconds": 7200,
      "process": { "…": "process identity, as for a holder" },
      "budget": { "memoryMb": 7168, "cpuPercent": 1200, "scratchMb": 3072 },
      "project": "app-alpha",
      "priority": 10
    }
  ]
}
```

`project` is the run's `--project` or the passport of the directory it started in. `priority` is the
node's word for that project, in the settings of the node:

```bash
devkit settings priorities app-alpha 10 --why "its release goes first today"
```

A project nobody named has priority 0. The line written before this order (`run-waiters.json`,
`run-waiters/v1`) is not read: a DevKit of that line still writes it, and its runs are not ordered
until they take this one.

`waitingSince` is the moment of the first refusal, not the process start. A waiter killed by a signal
that nobody catches leaves its record; a reader judges it by the process identity, like a holder
(`process.startId` against `/proc/<pid>/stat`), and does not show it, and the next one to enter deletes
it. `readRunWaiters(stateRoot)` from `stitchdevkit/release` returns the live waiters in order of
admission and does not change the file; `runQueueFile` names the file for a reader that does not
import the package.

A display reads the whole line as one answer, `readNodeQueue()` from
`stitchdevkit/release/run-observation`: `ok` with the holders (each carrying its admission `id`,
`project`, `scope`, typed `kind`, boundary-verified `launchedBy`, `task`, `initiator` and structured
`actor`) and the waiters by `position`
(each carrying the `id` [it will have in its place](#a-program-is-told-that-a-run-has-ended), its planned
`scope` once chosen, or `null` before then, typed `kind`,
`launchedBy`, `task`, `initiator` and `actor`), `unmanaged` for a node with no run policy, `unavailable` with the reason and
diagnostic `detail` (naming the unreadable file path and failing field) — never an empty line in
its place (`NodeQueueSnapshotSchema`). Every admitted run
place resolves one `devkit-run-<12hex>.scope` unit and records it in `run-places/<admissionId>.json`,
in the `systemd-run` wrapper and in `DEVKIT_RUN_PROGRESS`, while holder `launchedBy`/`kind`
live in `run-places/launcher-<admissionId>.json`, waiter metadata live in
`run-places/waiter-<waitId>.json`, `task`/`initiator` live in `run-places/origin-<id>.json` and
structured `actor` lives in `run-places/actor-<id>.json` so `run-admissions/v2`, `run-queue/v1`
and `run-origin/v1` remain readable by
earlier DevKit installations sharing the host. Direct CLI invocations of `runner.ts check`,
`runner.ts gate` and direct/local forward `runner.ts deploy` enter the same re-entrant queue automatically, and so do
`devkit release check|gate|deploy`: the CLI takes `release` off before the runner sees its command, and the run is
started again under the place with that word said back (`runner/runner-run-place.ts`). `devkit run` and host
`devkit run` accept `--kind <quality|gate|verify|release|build|test|acceptance>` and declarative
`--plan <file.json|->` (`run-step-plan/v1`), `stitchdevkit/release/run-observation` exports
`openRunProgress` and `summarizeRunProgress`, and `devkit doctor --run-queue` audits
`package.json` scripts for `--observe-only` bypasses, work under `--kind wait` and unwrapped heavy commands.
`launchedBy` (`WorkOwnerSchema` from `stitchkit/service-host/work`) is populated only when the
caller's boundary proves the environment claim (`STITCHKIT_WORK_ORIGIN` verified by
`checkWorkMembership`, or session multiplexer variables inside `<launcher>-session-<id>.scope`);
unproven variables are never recorded. Active, orphaned, and returning stand pauses plus recent
pause history are read through `readNodeMemoryPauses()` from `stitchdevkit/release/run-observation`.

### A waiting run sleeps without its program

A run that waits needs almost nothing of what `devkit run` has loaded. When its turn is not near, its process
replaces its program by a bare Bun that holds 3 to 4 MB in place of about 57 MB, and replaces it by `devkit run`
again when the turn comes near. For whoever started it nothing happens: the PID, the output, the exit code, the
time it waits and the step it is shown as stay the same.

- **Who sleeps.** The process of a `devkit run` that has asked twice from the line, is not among the next ones and
  sees another run that asks. The next ones stay awake: the first for each kind of place, and everything that may
  pass it. A run started out of turn and a script that takes a place through the library never sleep.
- **What wakes it.** Its turn, the end of its waiting time, another run that takes its place, a signal, and the
  silence of the others: when nobody has asked for 15 seconds, the first sleeper wakes, and each one behind it three
  seconds later. So the end of the only run that was awake costs seconds and not the line.
- **What it reads.** One file when it is written, `run-places/rest.json` (`run-rest/v1`). Every ask writes it under the
  lock of the line: the order, who sleeps, who is next and what each waits for. The run that starts names the next one.
- **What it says when it wakes.** Runs of its command finish while it sleeps, and by them it may be light or short
  now. Every ask writes what the run says of itself into its record (`expected-<id>.json`), so the line and the run
  judge it by one. By two of them each would leave a free resource to the other.
- **What it keeps.** The kernel lease of its place in the line and its state, in open files that go on with the
  process, one of each however often it sleeps. A signal in the moment it has no program that listens ends it as one that nobody catches.
- **When it cannot.** The run says `this run waits with its whole program: <reason>` once and waits as before.

A place that is given back is taken within a quarter of a second or as soon as the next run has started its program
again: a run that is awake looks whether the holders changed four times a second, and asks when they did.

### Steps of one long program

A render, an upload or a copy is one process, so it has no plan of commands to show. Its own lines can say how
far it is:

```bash
devkit run --label film --kind build --progress-match '^\[film\] ([0-9]+)/' --progress-total 378 --progress-name frame -- blender …
devkit run --label import --kind build --progress-match '^done ' --progress-steps read,convert,send -- ./import.sh
```

| Option | What it says |
|---|---|
| `--progress-match <regexp>` | which line counts. Its first group is the number done; without a group each such line is one more |
| `--progress-total <n>` | how much there is to do. More than 20 units are shown as 20 steps, `frame 1–18` and on |
| `--progress-name <name>` | what the units are called, `step` by default |
| `--progress-steps <a,b,…>` | the steps by name, in place of a total |
| `--progress-failed <regexp>` | which line says that the step it stands in has failed, for a program that goes on after it |

The run then publishes the same record as a run with `--plan`: the current step, the percent and, after one
success, what is left. A line redrawn with a carriage return counts each time, colours are not a part of
it, and the number never goes back. Both output channels are read, and every byte is passed on.

- A program that exits 0 before it reached the total has failed: the run is red with
  `run-progress-incomplete` and exits 1. Any other exit code is the program's own.
- A named step passes when the next one begins. A line of `--progress-failed` makes it `failed`, the run fails
  even when the program exits 0, and a step the program never reached is `skipped`. The record of a run without
  the option has `stepsJudged: false`: when the run failed, its passed steps are only steps that were got past.
- A program that finds a part already done has to say so: print the count at the start as well, or a repeated
  run that has nothing left to do fails.
- `completedSteps` of the record counts the steps that ended, the failed one among them; how many units were
  done is in the line of the run.
- The program writes to a pipe and not to a terminal, so many print without colour or in larger
  portions, and it has no keyboard. When it prints late, turn its buffering off (`python -u`, `stdbuf -oL`).
- `--plan` and `--shards` have steps of their own and are refused together with it.

A program that does several steps at once, or takes more on while it runs, names the step in its line, with the
group `(?<step>…)` in either expression:

```bash
devkit run --label app-check --kind acceptance --progress-steps names,freeze,look \
  --progress-match '^(?:also )?done \d+ (?<step>[\w-]+)' --progress-failed '^FAIL (?<step>[\w-]+):' -- ./check.sh
```

Each step then ends by its own line, in any order, and a name that was not declared joins the steps of the run.
A step without a line of its own is `skipped` when the run fails: it neither passed nor failed.

### A run on a build made earlier

`--sources-at <instant>` says when the code of the run was taken. The run history keeps it as `sourcesAt`, and
`null` means that the run read the tree from its start on. Tasks that wait for the run and were written after
that moment are left to the next one ([task-cards.md](./task-cards.md#a-task-that-waits-for-a-run)).

### Waiting for something that happens elsewhere

A wait for a build of another machine, a file or a release does no work, so it is a kind of its own. It takes
no run place, starts at once however busy the node is, and always has a deadline:

```bash
devkit run --label ci --kind wait --deadline 1800 -- gh run watch 123 --exit-status
devkit run --label renames --kind wait --deadline 3600 --progress-match '^ready ([0-9]+)/' --progress-total 7 --progress-name session -- ./wait-for-renames.sh
```

The command ends when what it waits for has happened. How it ended is its status in `readNodeRunProgress()`:

| Status | What happened | Exit code |
|---|---|---|
| `passed` | the command exited 0 | 0 |
| `expired` | the deadline came first; the command and all it started were stopped | 124, with `wait-expired` on standard error |
| `failed` | the command exited with another code | the command's own |
| `aborted` | the wait was stopped from outside | 143, 130 or 129 |

- `deadlineAt` of the record says until when it waits, so a reader can show the time left. No other kind has it.
- Counting is optional and works as for [one long program](#steps-of-one-long-program). Without it the wait is one step.
- An expired wait has no `failedStep`; `completedSteps` says how much had happened by then.
- Waits are kept neither among the unplanned failures nor in the history of a label: how long one took says nothing
  about the next.
- A command that builds or tests is refused with `wait-is-work`, and `devkit doctor --run-queue` reports such a package
  script as `bypass-wait`. What a script starts deeper is seen as
  [heavy work outside the queue](#heavy-work-outside-the-queue-is-seen-and-refused).
- The options of a place (`--wait`, `--no-wait`, `--memory-mb`, `--attempts`, `--shards`, `--plan`) and
  `--observe-only` are refused with it.
- The record is `run-progress/.waits/<id>.json`. An older DevKit on the node reads the progress folder strictly and
  would refuse a kind it does not know; it passes over names that begin with a dot.
- `devkit queue` renders active top-level waits (`waits  <label> (<project>), PID <pid>, <done>/<total> (<percent>%) [· <step>], since <startedAt>[, until <deadlineAt>]`) beside queue holders and waiters without counting them against `places`, while `devkit queue --json` keeps `NodeQueueSnapshotSchema` strictly unchanged.
- In-process external release waits (`watchWorkflowRun`, `requireGreenWorkflowRun`, `npmStage`, `waitForAcceptedRegistryArchives`, `verifyStage`) write directly to the same `run-progress/.waits/` contract through `openRunProgress({ kind: 'wait', ... })` using `updateSteps`, `setLabel`, and `finish('passed' | 'failed' | 'expired' | 'aborted')` so GitHub Actions job progress (`done/total`) and npm visibility waits appear live in `devkit queue` and `readNodeRunProgress()`.
- Once a GitHub Actions wait finishes (or when a viewer inspects any historical `runId`), `readCiRun({ runId, repository?, project?, cwd? })` from `stitchdevkit/release/run-observation` queries GitHub Actions through DevKit's shared bounded `gh` transport (`runReadOnlyGhApi` + `readWorkflowRunJobs`), correlates optional `releaseId` from DevKit's local publications and release history, and caches snapshots atomically under `<devkit state>/ci-runs/` (`15 s` TTL for `queued`/`in_progress`, `24 h` TTL for `completed`, mode `0o700`/`0o600`). The pure browser-safe wire schemas (`CiRunSummarySchema`, `NodeCiRunSnapshotSchema`, and their enums/TTL constants, using additive-tolerant `z.object` for `N-1` clients) are exported from `stitchdevkit/release/contracts` (as well as `stitchdevkit/release/run-observation`). When `gh` is unavailable, `readCiRun` falls back to a matching running `kind: 'wait'` record (`source: 'live-wait'`) if one exists, or returns `{ status: 'unavailable', reason, detail }` honestly without fabricating zeroes (`a-ci-run-is-read-and-cached-by-id.test.ts`).

### How long the runs of a label take

A finished run keeps its time past its progress record, so a run that took four times longer than the
others can still be asked which step it was:

```bash
devkit run history --label deliver            # its last runs, their longest steps, the usual time
devkit run history                            # every label of this directory's project
devkit run history --label deliver --json     # `run-history/v1`, newest run first
```

`--project <id>` names another project, `--all-projects` looks at all of them, and `--limit` takes more
than ten runs. A program reads the same through `readNodeRunHistory()` from
`stitchdevkit/release/run-observation`; `since` and `until` give it the runs of a period, a run that only
partly ran in it included.

Each label says how far back it goes. `oldestStartedAt` is when its first kept run started, and
`olderMayBeDropped` that its runs reach a bound of what is kept, so earlier ones may be gone. A period before
the earliest `oldestStartedAt` of the node is not known, which is not the same as one in which nothing ran.
What the history never holds is work outside the queue: a run names it as it ends and does not keep it.

A run with a plan (`--plan`, a gate, a quality check) keeps every step with its time and outcome; a
command without one keeps its whole time. A failed run is kept with the step it failed at. The time is the
work's own: the wait in the line and the closing of the scope are not in it.

A run that its operator stopped, or that was killed, is kept as `aborted`, with the step it was cut at
(`running`) and the ones that never started (`pending`). It moves no usual time. A run is written down
when it starts and every five seconds after, so the end of a killed one is known to about five seconds; it
is told by the first reader that finds its process gone. A run that ended while it waited for its place
never started and is not kept. A program that wants to hear of an end at once
[follows the changes](#a-program-is-told-that-a-run-has-ended).

Beside its time a run says who and what it was, and what it took:

| Field | What it says |
|---|---|
| `actor`, `task` | who started it, and the task named with `--task`. `{ kind: 'unknown' }`: nothing in the environment said who |
| `queuedAt` | when it asked for its place; until `startedAt` it waited |
| `steps[].startedAt`, `steps[].finishedAt` | which steps of a wave ran beside each other |
| `parentId` | the run it was started inside; what it spent is a part of what that one spent |
| `waited` | what it waited for, in order and without gaps: the runs that held the place or the `resource`, or the one before it; empty when it got its place at once, `null` when that is not known |
| `deliveries` | the [deliveries](./delivery-stages.md) it named with `--delivery`, by id |
| `releaseId` | the publication it was a stage of, the `invocationId` of `readNodePublications()` |
| `usage.cpuMs` | CPU time of the run and everything it started, on macOS with [the virtual machines and simulators it called for](#a-light-run-takes-the-place-of-its-resource) |
| `usage.peakMemoryBytes` | the most memory a sample saw, one a second: the anonymous memory of its scope, or the memory of its processes on a node without budgets: what is resident on Linux, the footprint on macOS |
| `command` | the digest of its command, by which it is known to be short |
| `shortPlace` | whether it ran in [the place for short runs](#short-runs-do-not-wait-for-long-ones) |
| `resourcePlace` | `true` when it ran in [the place of its resource](#a-light-run-takes-the-place-of-its-resource), omitted otherwise |
| `undeclaredResources` | the [shared resources](#waiting-for-a-shared-resource-before-taking-a-place---needs) it used without `--needs`, each with `waitedMs`, how long it was seen waiting inside its place; `waitedMs: null`: no wait was seen. An empty list: it was watched and used none. `null`: nobody looked |
| `compressedMemory` | on a Mac, how much of [the room for compressed memory](#the-newest-run-is-stopped-before-the-mac-is) was taken, from 0 to 1: `atStart`, the `most` while it worked, and `stoppedAt` when it was stopped for it; omitted where there is no such figure |
| `outOfTurn` | the word it [started out of turn](#start-a-run-out-of-turn) by, with where it was said |
| `revision.commit`, `revision.tree` | the commit it ran on, and a digest of the files as they were, committed or not |

Two runs with one `revision.tree` ran on the same code, also when it was committed between them. `null` is
what was not measured or not named, never a zero: a run without a scope of its own, every run on macOS
among them, has no memory, and its CPU time counts the processes that ended and were waited for. A run
that an earlier DevKit kept has `null` in every field it did not write.

A run that ends otherwise than the last one of the same command, in the same directory and on the same files, is a flake.
It says so at its end, `→ flake: it passed, and it failed at … on the same files`, `devkit run history --label` counts
them, and `flakes` of `readNodeRunHistory()` has each with the `id` of both runs. Nothing is written for it, so the runs
kept before 0.338.0 answer too. A run with `--sources-at`, one without a single command and a stopped one are left out.

`runLibraryRelease` hands each stage command the environment that names its publication, as the second
argument of `run`; pass it to the command, and the gates of the release carry its `releaseId`.

At its end a run says one line on standard error:

```text
→ run time: 3 min 59 s, usually 1 min 0 s (median of 20 runs); slower than usual: send 3 min 7 s, usually 10.0 s
```

The usual time is the median of the last twenty passed runs of the label in the repository, by step as well,
and is said from three of them on. A project with a public and a private repository has a usual time in each, and
`devkit run history` and `readNodeRunHistory()` list them apart, with `repository`. It is the `identity.repositoryId`
of the passport above the directory the run started in. `null` is a run outside any, or one an earlier DevKit
kept: such runs count for the repository when the project has only one with runs, and stand apart when it has more. A run or a step is slower than usual when it took half as long again
and at least a second more. Give runs that do the same work one label, and runs that do not different ones.

The times stand in `<stateRoot>/run-progress/history/runs/`, one file for each label and project
(`run-time/v1`), for 90 days and at most two thousand runs; the last line of an `id` is the run. The runs that
have not ended are in `open/` beside them. A run with a plan is written once, by the process that holds it:
the plan writes a line of its own only when no living holder has the run open. Files written before 0.338.0
have two lines for such a run, the first without `usage`, so a program that reads them itself takes the last
line of each `id`. DevKit 0.332.0 on the same node counts an aborted run as a line it cannot read. A time that cannot be written is said and changes
nothing in the run.

### A program is told that a run has ended

A program that shows runs, or acts when one is over, follows what happens to them instead of asking the queue
and the history again and again:

```ts
import { followNodeRunChanges } from 'stitchdevkit/release/run-observation';

for await (const page of followNodeRunChanges({ after: savedCursor, signal })) {
  if (page.status === 'expired') await readTheHistoryOnce();
  else for (const change of page.changes) show(change);
  await save(page.cursor);
}
```

| `type` | What happened | What it has beside the run |
|---|---|---|
| `queued` | the run stands in the line; one that got its place at once has no such change | |
| `started` | its work began | `startedAt` |
| `finished` | it ended | `status` (`passed`, `failed`, `aborted`), `failedStep`, `startedAt`, `finishedAt`, `durationMs` |
| `left` | it is gone and never began: it gave up, was stopped, replaced or killed, or its place went back | |

Each change (`run-change/v1`) names the run: `id`, `parentId`, `label`, `project`, `kind`, `task`, `cwd`. `at` is when
it was written. A `status` of `null` is a run whose launcher could not say how it ended, and the history does not keep
it. The steps of a run are in the history: `readNodeRunHistory({ label, project })` reads the one file of its label.
A run started inside another one ends under the name of its plan, as the history has it; its `id` does not change.

**One number.** `id` is the same in the line (`waiters[].id` of `readNodeQueue()`), in the place (`holders[].id`), in
every change and in the history. `waiters[].id` is `null` for a run that an earlier DevKit put in the line, and for a
workload of `runNodeWorkload`, which the history does not keep. `waitId` stays what a waiting run is raised by. A plan
followed in a place has the number of the place, also when the run was started inside another one.

**From a place on.** `readNodeRunChanges({ after })` answers one page, and `followNodeRunChanges` the same pages as
they come. The first page comes at once, also when it is empty. A program that keeps the last `cursor` gets what
happened while it was off, once. Without `after` the first page is empty and its `cursor` is the end of the journal:
take it first, then read the queue, and nothing falls between the two. The journal is kept for 30 days; an older cursor
is answered `expired`. A line this version cannot read is counted in `unreadable`, and a journal that cannot be read is
thrown, never told as a quiet node.

**A killed run.** A run that ends by itself is told as its end is written down, and the follower is woken by the file. A
killed one tells nobody. Its process holds a kernel lock beside its record, and the kernel gives it back when the
process is gone, so while a run waits, has a place or works, the follower asks for those locks once a second and writes
the change itself: `aborted` for one that worked, `left` for one that never began. With no run on the node it asks
nothing. `readNodeRunChanges` and the start of the next run do the same. `finishedAt` of a killed run is the last time
it was seen alive, at most about five seconds before its end. A run of an earlier DevKit has no lock: its process is
asked for, every fifteen seconds.

A reader that may not write in the state of the node is told everything but the killed runs, which then come with the
next run or with a reader that may. A run started under another account whose files the reader may not read is an error,
as it is for the history.

The journal lies in `<stateRoot>/run-progress/history/run-changes/`, one file for each day. Its lines are only added,
and whole files leave. The number of a run that has not begun lies in `run-places/number-<waitId>.json`, and in
`run-places/placed-<id>.json` once it has its place. A change that cannot be written is said and stops no run.

### Stand pause attribution, expected return, and history

When a heavy run pauses the services listed in `pause-stands` (`pauseStandsForRun`),
`admitRunPlaceHeadroom` prepares existing pause records before measuring (`prepareHeadroomStands`)
and then pauses active stands incrementally in the order of the list, stopping
as soon as live available memory covers the run's requested memory budget and leaving later stands
untouched. `keep-stands` names the services no run stops, `stand-slice` the slice they are all in (such as
`dev-stands.slice`, left out of the measured work with `exemptCgroups` of `outside-queue`). `bun run status`
compares the lists with systemd: a listed service it does not have loaded, and a loaded service of the
slice that neither list names, are said and are not green. Orphaned
holds left by exited runs whose stands remain stopped and listed in `pause-stands` are adopted
directly into the incoming run's `<pid>.json` (written atomically before removing the dead owner's
record) rather than restarted right before a heavy run, and are restored when the adopting run
finishes (or at once if the run is refused or waits on disk space). Stands recently started by
DevKit within the startup warmup window (`STAND_WARMUP_MS`, 120 s, observed from both active
`returnedAt` records and recent `history.jsonl` entries) cannot be trusted at their cold startup RSS
and are re-paused before measuring headroom rather than letting a queued run admit on fake free
memory and overflow the shared slice once those servers warm up; once past `STAND_WARMUP_MS`, warm
stands whose real memory already fits are left untouched. The per-PID pause file
`<stateRoot>/release-memory-pauses/<pid>.json` remains strictly `release-memory-pause/v1` and always
writes `standKinds` mapping every paused stand to `'systemd'`; records without `standKinds` or
naming an unsupported supervisor kind are refused fail-closed. Attribution metadata live in
the companion sidecar `release-memory-pauses/context/<pid>.json` (`release-memory-pause-context/v1`,
mode `0640` under a `02770` Linux / `0750` non-Linux directory), written before each stop and bound
to `<pid>.json` by `(pid, process, pausedAt)`. It records `admissionId`, `label`, `project`, `kind`,
and per-stand `reasons` captured from `pause-stands`, and is removed whenever `<pid>.json` is
removed or swept when orphaned during `recoverReleaseMemoryPause`. Any abort signal or supervisor
stop failure mid-pause restores the stands already stopped before propagating the error.

Restoring stands (`runRestore`) checks which paused stands are already active before calling
`systemctl start` (running `systemctl reset-failed` when recovering a failed unit) so a stand
started manually during the pause is left running rather than restarted. If all paused stands are
already active or are no longer loaded in systemd (`left-systemd`), `<pid>.json` and its context
sidecar are removed at once instead of waiting through the 30-second settle window; during
settlement, systemd units stuck in `activating`/`auto-restart` or `failed` are detected as fallen.
Every transition appends a `release-memory-pause-history/v1` record (`returned`,
`started-again`, `left-down`, or `started-externally`, with `interrupted: true` and interruption
`detail` on `SIGINT`/`SIGTERM`/`SIGHUP`, mid-pause abort/stop failure, and `SIGKILL`/crash recovery)
under a kernel file lock (`.history.lock`) into `release-memory-pauses/history.jsonl` (mode `0640`),
pruned on write to 7 days and at most 1,024 entries. If stand restart fails during return or crash
recovery, stands that did come up are recorded as `returned`, failed stands are recorded as
`left-down` (`restore-start-failed` / `recovery-start-failed`) and retained in `<pid>.json` without
`returnedAt` so observers and later recovery retry them.

`readNodeMemoryPauses()` joins each record with its matched context (falling back to live queue
holders by PID for active pauses without a sidecar), the services of `pause-stands`, and recent
history (`historyWindowMs`, defaulting to 24 hours). For `state: 'active'` holds
only, it derives `expectedDurationMs` and `expectedReturnAt` from live `run-progress/v1`
(`summarizeRunProgress`), falling back to the newest non-zero `run-progress/history` entry matching
`project` and `kind` (only when unambiguous if `kind` is `null`); orphaned and returning holds
always report `null` ETA. Unreadable settings, pause records, context
sidecars, or `history.jsonl` fail closed as `status: 'unavailable'`. `apps doctor`
(`host-apps-doctor/v1`) includes `standPauses` and degrades whenever orphaned or unknown holds,
unrecovered `left-down` stands, or unreadable pause records are present.

Operators inspect current holds and history locally with
`devkit stand-pauses [stand] [--hours <n>] [--json]` and over read-only node lanes with
`node-stand-pauses-read [--stand <name>] [--hours <n>] [--json]` (`effect: 'read'`, zero path
flags). Human output separates `active` holds (with expected return and a warning not to start
manually) from `orphaned` holds (explicitly stating the pausing process exited and recovery is
pending), `returned` settling records, and unrecovered `left-down` stands.

### A queue by file locks, without cgroups

On macOS or a host without systemd a node still queues its heavy `devkit run` workloads: with `places` set and
no `run-budget`, runs take places by file locks, and nothing holds them to a budget
([where that queue lies](./node-settings.md#the-settings)). Without `places` the host stays `unmanaged`; settings
nobody can read fail closed as `policy-unreadable`.

Queue-only runs use the same `run-admissions.json` / `run-queue.json` registries and `run-places/`
sidecars under `<stateRoot>` as Linux envelope runs, plus a per-holder exclusive kernel `flock`
lease (`run-places/lease-<admissionId>.lock`) so an abrupt `SIGKILL` releases the slot immediately
and never leaves a stuck holder. Re-entrant nested `devkit run` calls carry
`DEVKIT_NODE_RUN_QUEUE`, verified against the live admission and kernel lease before passing
through. `readNodeQueue()` returns the standard `NodeQueueSnapshotSchema` (`scope: null`,
`memoryMb: null`, `id`, `project`, `kind`, `launchedBy`), and `run-progress/v1` links by
`admissionId` in `<stateRoot>/run-progress`.

### Live progress of named runs (`run-progress/v1`)

Executors (`devkit quality check`, `runReleaseGateBatches` / `runEveryReleaseGate`,
`runLocalReleaseCheck`, `verifySelf`, the release engine and `bun run gates`) publish their ordered
step plan, active step, optional working directory (`cwd`), per-step start/finish timestamps and
outcomes, and final verdict beside the node's run registry under
`<stateRoot>/run-progress/<id>.json` (`run-progress/v1`) on managed nodes, or under
`<account-home>/.local/state/stitchdevkit/run-progress/<id>.json` on unmanaged hosts. `verifySelf`
resolves `project` from `.passport.json` (`identity.project ?? identity.repositoryId`) or
`package.json` (`name`), and `devkit quality check` uses
`identity.project ?? identity.repositoryId`; when neither declares an owner, `project` remains
`null` alongside `cwd` so observers can highlight and trace unowned runs.

Test harnesses and isolated fixtures never leak records into the host's `run-progress/`: release
engine runs targeting a `nodeProfileFile` with `environment: 'test'` or an isolated `stateRoot`
suppress ambient `DEVKIT_RUN_PROGRESS` inheritance for both the release and its candidate
gates (`DEVKIT_RUN_PROGRESS=off`, exported as `RUN_PROGRESS_DISABLED`), and
`DEVKIT_REFUSE_REAL_NODE_ROOT=1` is enforced at both the passed `environment` and the process
`Bun.env` level so synthetic `environment: {}` calls inside tests never write to real host progress
directories even when `DEVKIT_RUN_PROGRESS` or `DEVKIT_NODE_ROOT` is set or omitted.

`withNodeRunPlace` and `withNamedRun` never fabricate wrapper progress: they pass the progress root
and run identity (`admissionId`, `namedRunId`, `project`, `scope`) through
`DEVKIT_RUN_PROGRESS`. The top-level executor claims that run's ID; nested executors (such as
a quality check inside a release gate wave) write their own record linked via `parentId`, keeping
both the outer wave plan and the inner check steps intact. Observers use
`resolveRunProgressRoot(runs, { admissionId | namedRunId })` and
`summarizeRunProgress(root, now, runs)` (from `stitchdevkit/release/run-observation`): the parent
record stays authoritative for status, percent and wave-aware ETA (`max` per parallel wave rather
than summing concurrent steps; terminal child records never displace a running parent), while an
actively running descendant step is surfaced via `activeChildStep` (`selectActiveChildStep`).

When a run finishes cleanly with every step executed, its measured per-step durations are saved
under `run-progress/history/<sha256(project, planDigest)>.json` (`run-progress-history/v1`). Later
runs of the same project and identical plan attach those durations as `previousSuccess` so an
observer can weight progress and remaining time by real step lengths instead of raw step counts. A
failed run never overwrites the last successful history, records `status: 'failed'` with
`failedStep`, and remains readable for 15 minutes (`RUN_PROGRESS_RETENTION_MS`) before expiring.

`readNodeRunProgress()` from `stitchdevkit/release/run-observation` returns `status: 'ok'` with live
and within-retention completed runs (`NodeRunProgressSnapshotSchema`) — reporting a crashed running
owner whose process is proven gone as `status: 'aborted'` — or `status: 'unavailable'` with `reason`
(`policy-unreadable`, `store-unreadable`, `record-invalid`, `process-unavailable`) and `detail`
whenever a policy, directory, progress file or process probe cannot be read.

A run that declared no plan (`devkit run -- <command>`) has no progress record. When it fails, its failure is told beside
`runs`, in `unplannedFailures`: `id` (its admission, or its named run on a node without places), `label`, `kind`, `project`,
`cwd`, `status: 'failed'`, `startedAt`, `finishedAt`, `durationMs` and `actor`. There are no steps in it because none were
declared. It is kept for the same 15 minutes.

- A failure is an exit code other than 0, or an error of the command. A run stopped by a signal or by Ctrl-C (exit 130) did not fail.
- A repeat replaces the failure: a run of the same project, label and author that began after the failure ended and came to its
  own end. After one that passed nothing is told, after one that failed only the last failure is. A repeat stopped half way
  changes nothing. The author is the session, person or workflow; the model and the number of a CI run are not part of it.
- A run that declared a plan is told by the plan alone, and a run inside another one by the outer run.
- The record is `run-progress/.failures/<id>.json` (`run-failure/v1`). An older DevKit on the node reads the progress folder
  strictly and passes over names that begin with a dot.

## Installed contract for public consumers

The contract requires a node surface of version 0.191.0 or newer. A public consumer does not import
the private SDK. The node installer ships `node-workload-run` into the shared bin root and into the
versioned node multicall. This entry calls the same `runNodeWorkload`, the shared admission/lock and the
co-installed guard. It has no separate policy, registry or scheduling engine. The internal package entrypoint
`entrypoints['workload-run']` (not linked into `node_modules/.bin`) provides the same source entry for SDK installations.

Protocol discovery: `node-workload-run --describe` returns
`node-workload-protocol/v1` with the full JSON Schema of the request/result. The call itself:

```text
node-workload-run --request /absolute/request.json --result /absolute/result.json
```

The request `node-workload-request/v1` contains `label`, `mode`, `executable`, `args`,
`cwd`, `scratchRoot`, `timeoutMs`, `maxOutputBytes`, `maxStdinBytes`; optionally
`profileFile`, `env`, `envPolicy`, `killGraceMs`, `cleanupTimeoutMs`,
`budget: {memoryMb,cpuPercent,scratchMb}`, `io` and `waitSeconds`. `waitSeconds` stands the request in
the node's line (`runNodeWorkload`, the same loop as every heavy run) beside its `timeoutMs`, which
grows by it; absent or 0 refuses a taken place at once, because the caller bounds the whole call.
`mode: disposable` means a finite workload; resident mode yields an exact refusal.
`io` is absent or equals `finite`: stdin is read until EOF; output may
be passed in portions. An explicit `streaming` or `pty` yields
`run-workload-io-unsupported` before stdin is read, the lifetime is obtained and the payload is started.
This is not an API for interactive terminal exec, stdin continuation or a resident supervisor.
The path/request/result belong to the consumer: a separate temporary directory 0700,
request 0600, a new result path, cleanup of the directory only after settlement.
The request is limited to 1 MiB and must be a regular file, not a symlink; secrets are passed
in the request file, not in argv. This is a trusted local operation, not a privilege/security sandbox.

Binary stdin is read until EOF under the same deadline and maxStdinBytes. Payload bytes
on stdout/stderr are passed without JSON, base64 or terminal diagnostics;
the structured outcome is written to an atomic result file 0600 after engine
settlement, including the cleanup attempt. A refusal does not start the payload.
The result status is `completed`, `refused` or `failed`:

- `completed`: `admissionId`, the actually applied `budget`, the payload `exitCode`, `signal`, `reason`
  and optional `failures[{source, message, detail}]`; completion of the
  attempt does not by itself mean a successful payload — check exitCode/reason.
- `refused`: the exact engine `reason`/`detail`, CLI exit 125.
- `failed`: `reason`/`detail`, including a native/cleanup cause, CLI exit 126.

On completed the CLI passes the payload exitCode, or 1 for a null exit. The payload may also
return 125/126, so the classification is determined by result.status, not by the
exit code alone. A missing/invalid result is an incomplete outcome, not success.
A SIGKILL of the launcher cannot leave a new result; the next admission uses the
existing recovery/fence and proves whole-tree cleanup before admitting again.

Memory capacity is measured under the existing atomic admission lock for the host and all
ancestors of the target cgroup. Every holder keeps its full budget: what its scope uses already is
gone from the free memory, and the rest is subtracted. Two pending callers cannot take one headroom, and
memory in use is not counted twice. A scope whose use cannot be read, and any scope outside a declared
slice, is subtracted whole. The scratch check
uses the same lock and the request's scratch budget. The declared budget
is kept in the admission/manifest and held until the scope is proven cleaned up;
the guard refuses on a manifest/reservation mismatch. The budget record is also carried by
an ordinary `nodeRunAdmission`: it writes the node's envelope and checks memory against the already
held places, and a single run is judged by its own headroom check.
An unknown budget of an active participant yields `run-admission-memory-unverifiable`,
and is not counted as zero. An overflow, a damaged source and registry do not become
a successful admission. Exceeding the node ceiling yields `run-workload-budget-exceeded`.

A shared registry with a budget requires a 0.249.2 reader: an old strict reader does not
understand the new field and refuses. Before introducing the new launcher, the readers of the
shared admission root are updated and the old active workloads are finished. The node policy and its
values do not change in the process. SDK qualification proves this finite launcher;
connecting native agent execution to it is checked by the owner of the corresponding harness.

The consumer runs the entry directly, without a shell/wrapper: the direct parent PID/lifetime
is pinned by the public `stitchkit/process` owner API by boot/namespace/start identity.
Death, PID reuse or unavailable lifetime evidence cancel this owned workload.
Unavailable is not declared a proven death and does not allow age-only reclaim.
Pass cancellation as a SIGTERM/SIGINT signal to the entry itself; it interrupts the payload
and waits for cleanup. The caller must not kill the launcher with an immediate SIGKILL as an ordinary
abort: that is the crash recovery path. The whole time, including waiting for stdin EOF, is bounded by
request.timeoutMs; the guard/scope keep their own finite deadline.

A minimal Bun consumer uses only the built-in process/files:

```ts
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const directory = await mkdtemp(path.join(os.tmpdir(), 'finite-tool-'));
const requestFile = path.join(directory, 'request.json');
const resultFile = path.join(directory, 'result.json');
try {
  await writeFile(requestFile, JSON.stringify({
    schema: 'node-workload-request/v1',
    label: 'decode', mode: 'disposable',
    executable: '/usr/bin/example-decoder', args: ['--stdin'],
    cwd: directory, scratchRoot: directory,
    timeoutMs: 30_000, maxStdinBytes: 8_388_608, maxOutputBytes: 1_048_576,
    // optional profileFile selects node-owned policy; budget can only narrow its ceilings.
  }), { mode: 0o600 });
  const child = Bun.spawn([
    'node-workload-run', '--request', requestFile, '--result', resultFile,
  ], { stdin: inputBytes, stdout: 'pipe', stderr: 'pipe' });
  // To cancel: child.kill('SIGTERM'); keep awaiting settlement/result.
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
    child.exited,
  ]);
  const result = JSON.parse(await readFile(resultFile, 'utf8'));
  // Validate result against the discovered schema at the consumer boundary.
  // Both result.status and payload exit/reason matter; stdout/stderr stay bytes.
} finally {
  await rm(directory, { recursive: true, force: true });
}
```

Numeric host policy/provisioning, mixed-UID directory ownership and actual
resident/editor coverage remain node-owner qualification. The entry supports
Linux/systemd/cgroup-v2 finite workloads; Darwin and resident mode refuse.

## Measuring live scratch and the terminal outcome

The package provides `measureDirectoryBytes(root, {mode})` for finite scratch and
`createDirectoryByteMeasurement(root, {mode: 'live'})` for repeated scans with a pinned
root dev/ino identity. Measurement is always strict: an unavailable tree refuses with a typed
error `run-scratch-measurement-unavailable` with a cause and is never read as zero bytes.
The `RunScratch` ceiling (`assertWithinCeiling`, `watchCeiling`) uses live mode, and
a watchdog that failed to measure the tree stops the run just as exceeding the limit does
(`run-scratch-ceiling-unverifiable`). The sweep of dead scratch writes `treeBytes: null` for an
unreadable tree and counts such directories separately in the summary.

Live mode accepts the disappearance of an inner file/directory only after
a second ENOENT observation and a check that the root is unchanged before and after it.
This is bounded reconciliation, not a general catch with zero: the other already measured
bytes are kept, while EACCES/EIO, a changed identity and a directory symlink substitution
refuse. The sizes are the logical bytes observed by the pass, not an atomic snapshot
of the whole changing tree; bytes deleted after measurement may remain
in this conservative slice. The guard repeats the measurement under the original root identity.

The guard attaches the monitor to payload settlement and publishes `.exit` even on a
monitor/startup refusal, when the manifest is valid and the receipt path is available.
`exitCode`/`signal` keep the observed payload result; `reason` is the primary
failure. The optional `failures` separately keeps `source: payload | monitor`,
`message` and `detail` with the native error code and cause chain. A monitor error after
payload exit 0 does not become success: check reason together with exitCode.
Inability to write the receipt remains an error, not a fabricated outcome.
The admission/manifest are removed after a measured whole-tree cleanup; a retained
result does not allow releasing a populated/unavailable scope.

## Lifetime of a finite workload

The admission UUID and the scope/unit are kept in the same registry: the workload phase is pending,
running or closing. The admission and the saving of pending happen before spawn. The guard inside the
named scope, under the same lock, checks the UUID, phase, unit and the lifetime of the external
supervisor, saves the measured kernel cgroup path before running; only then does it admit the payload.
There is no second registry or scheduler.

Success/cancel/crash recovery first saves the closing fence, then stops its own
unit and checks cgroup.events `populated 0` by the saved kernel path, or the confirmed
absence of an already fenced pending unit. Manager not-found with a populated kernel cgroup does not
mean the tree has stopped. After the proof, its own manifest directory is deleted; only then
is the reservation removed. While manager/kernel evidence is unavailable, the reservation
remains. A late StartTransientUnit cannot start a payload with a deleted or closing UUID:
the guard checks the token before spawn. So an initial unit not-found does not by itself prove
that the pending launch is over.

The supervisor stays outside the disposable scope. The guard observes its lifetime and the soft scratch
ceiling; RuntimeMaxSec and the cgroup limits apply to the scope. Resident mode is explicitly
unsupported: a long-lived agent does not occupy a build slot for its whole lifetime. A separate resident
policy requires a measured budget and its own owning provisioning decision. The shared launcher currently
supports Linux/systemd; it explicitly refuses on other platforms.

## End of a run: what it started is what stops

A gate run can leave background helper or child processes rooted in its scratch directory when a
stage fails, aborts, or is killed by `SIGKILL`/OOM. Leaving those processes alive keeps the run's
transient scope occupied and blocks subsequent queued runs on the node.

Four layers, each catches its own case:

1. **Scratch** (`run-scratch.ts`). One `/proc` reader — synchronous, and it also serves the async path.
   A process belongs to the run if its `cwd`, `exe` or `environ` contains the scratch directory; the
   process itself and its parent are excluded. The `exit` and `SIGINT/SIGTERM/SIGHUP` handlers first send
   such processes `SIGKILL` (`killRootedInSync`), then delete the directory. The sweep of dead directories
   does the same before deleting: a run killed by `SIGKILL` or the OOM killer called no handler, and the
   directory is the only thing that still names its processes. On a platform without `/proc` (macOS) a
   handler that cannot wait for `lsof` stops nothing and writes a line about it rather than staying
   silent; the asynchronous `release()` there still asks `lsof`.
2. **The gate script** (`scripts/gate-run-admission.ts`, entry `enterGateRun`). The whole `bun run gates`
   is one run: the controller works under root on Linux. Ordinary stages are executed as the publisher
   profile's `gateUser` or the original `SUDO_USER`; `test:native` stays under root and must execute the
   managed recipe with `DEVKIT_REQUIRE_NATIVE=1`. Missing Linux/root/systemd or no ordinary gate account
   is a named refusal, not a silent skip. A release's `gates` stage runs the same command.
   The place, the memory headroom check (against the budget the run declared itself) and the scope are
   taken by the package's `withNodeRunPlace` once, before the first stage, and the script is started
   again inside the scope (`systemd-run … bun scripts/gates.ts`); all stages run in one `devkit-run-*`
   scope. The run names itself in the environment (`DEVKIT_NODE_RUN` =
   `{unit, manager, scratchBytes, cpuPercent}`), and the cgroup proves it: a process whose cgroup does not
   end in this unit does not believe the variable. A stage started from inside (`coverage-floor.ts`,
   `mixed-generation-conformance.ts`, `runtime-generation-conformance.ts`) takes nothing; one started
   alone (`bun run test`, `bun run test:runtime-generations`) passes the same `enterGateRun` for itself.
   The stages have no other paths to admission: a test reads the sources and refuses a stage that itself
   calls `nodeRunAdmission`, `nodeRunEnvelope` or `measureReleaseHeadroom`. A node without an envelope
   bounds nothing. It does not call `process.exit` inside the block that holds the admission place:
   `enterGateRun` returns a code, `finally` gives the place back, SIGINT reaches `finally` and stops the
   scope, and a scope this process opened (`wrapper` non-empty) is stopped by `stopRunScopeAfter` on any
   outcome. A scope inside which the script was started (a caller opened it around the whole
   command) would stop the script itself too, so it is stopped by whoever opened it. Scratch
   (`coverage-floor.ts`, `withRunScratch`) stays with the stage: the disk ceiling is taken from the
   run's `scratchBytes`.
3. **The time bound of the scope** (`scripts/gate-scope.ts`, `scripts/gate-run-admission.ts`).
   `--property=RuntimeMaxSec` is set on the scope the envelope opens for the gates
   (`GATE_RUNTIME_MAX_SECONDS` = 7200 s): a forgotten scope is bounded in time regardless of whether
   whoever opened it is alive. The value is four times the longest gate interval measured in recorded
   release journals (1781 s), see `release-suite.md`, "Cost of the gates". Support:
   `systemd.scope(5)` on the node names `RuntimeMaxSec=` for a scope since version 244; the node runs
   systemd 255. Verified with a live scope: with a 2 s limit a unit with `sleep 120` went away by
   itself, without the limit it remained beyond a 6 s window (`run-scope-stop.test.ts`).
   The limit is not set on a workload scope (`runNodeWorkload`): its time is determined by the caller.
4. **Admission** (`nodeRunAdmission`). If the node policy names a slice, admission looks at the cgroup
   of that slice (`liveRunScopes`): a `devkit-run-<12hex>` scope with `populated 1`, except the one the
   process itself is in. A place is taken while there is a live owner in the registry **or** a live
   scope; a run present in both is counted once, so `max(live records, live scopes)` are taken. An
   orphaned scope (the owner died, the process remained) therefore takes a place and refuses the next
   launch by name: `run-admission-full … the rest is alive in <unit>… systemctl stop <unit>`. The
   `run-admissions/v2` registry did not change: its record schema is strict, and an old engine would
   have rejected it whole.
    Any `run-admission-full` prints the known registry holders (PID and operator label,
    workload unit if present) and the list of observed live scopes. Unknown PIDs or commands for an
    unregistered scope are not printed as measured facts.

## How slice headroom is computed

`measureCgroupMemoryRoom` subtracts from the cgroup usage what the kernel gives back under memory
pressure: `inactive_file + max(0, active_file − file_mapped) + slab_reclaimable − (file_dirty + file_writeback)`,
no more than the usage itself. `file_mapped` is subtracted from `active_file` in full, because mapped
pages lie in both lists: the estimate can only understate what can be dropped. The rest is usage:
`anon`, `shmem`, unreclaimable slab, mapped files. A class absent from `memory.stat` is counted as
zero. For the run's own scope the same definition (`ownUse`) applies, otherwise different things would
be subtracted on the left and on the right. The refusal names the arithmetic:
`run-headroom-insufficient: the node's run budget does not fit now — memory: X available in <slice>, Y required (<cgroup>: limit …, in use …,
counted as reclaimable … (inactive file … + unmapped active file … + reclaimable slab … − dirty …); not
counted: anon …, mapped file …)`.

A reading of a live slice (4 snapshots of `memory.stat` over 37 s): `file_mapped` 485–817 MB is larger
than `active_file` 271–275 MB in all four, that is, under this definition `active_file` adds nothing;
`inactive_file` 1.82–2.63 GB, `slab_reclaimable` 266–631 MB, `file_dirty` 54–111 MB. `memory.reclaim`
was not written: the formula is verified by reading, and the check "does not promise more than the
kernel gives back" was not performed on a real reclaim. Admission does not write `memory.reclaim`
(the slice belongs to the node operator, and reclaim evicts the neighbours' cache).

## Slice share (`slicePercent`)

The optional field `slicePercent` of the setting `run-slice` is the only share that runs together
may hold in the workload layer. It divides both the memory and the CPU of the layer with one number:

- memory: `memoryMb × places ≤ memory.max × slicePercent / 100`; `memory.max` is read
  where the kernel keeps it (the policy holds no copy);
- CPU: `cpuPercent × places ≤ layer capacity × slicePercent / 100`, where the capacity is
  the layer's `cpu.max` quota in systemd units (200% = two cores), and without a quota (no file or `max`)
  all cores of the machine; a quota larger than the machine is clipped to the machine.

The refusals are named: `run-envelope-exceeds-slice` (memory or CPU; the detail names the resource,
both numbers and the percent), `run-envelope-slice-unbounded` (the layer has no memory limit, there is
nothing to divide), `run-envelope-slice-unreadable` (`memory.max` or `cpu.max` cannot be read as a
size/quota, and a share skipped when it cannot be computed is a share nobody observes). Without
`slicePercent` memory is not checked, and CPU is compared with the whole machine
(`run-envelope-exceeds-machine`).

## The settings a run reads

`places`, `run-budget`, `run-slice` and the rest of what a machine decides about its runs are settings of the
node, shown and changed with `devkit settings` ([node-settings.md](./node-settings.md)).
`readNodeRunPolicy()` composes the policy of a run from them, and answers `null` on a node that sets no
budget; `resolveNodeQueueState()` then takes the queue of `places` alone. The profile of the node is opened
only for its `stateRoot`, and only when no `queue-folder` is set: by a minimal schema that passes over
unknown keys and newer kinds in unrelated sections, and still refuses broken JSON, an IO failure, a missing
or relative `stateRoot` and the retired `runEnvelope` field, with the path and the field
(`run-node-profile-unreadable`).

A setting that cannot be read refuses the run by name (`node-settings-unreadable`) rather than counting as
«there is no policy».

A deployment binding (`deployment-binding/v1`, `{ project, environment, node }`) is not a setting: it lives on
the release machine at `deployments/<project>/<env>.json` beside them, names the SSH alias of the node an
environment is released to, and is refused (`deployment-binding-misplaced`) under a path its own fields do
not name. `devkit bind <env> --node <ssh alias>` writes it and keeps the text it replaced.

## Migration of the shared registry

`run-admissions/v2` is not read by the old v1 reader. One cannot update one launcher and keep
the old writers on the same root. Before the transition, stop admission in all participants,
wait for the active runs to complete, check that the registry is empty and that no one holds the lock.
All participants accept one version and one root. An empty v1 allows the first v2 write; a nonempty v1
explicitly requires migration. The content of the lock file decides nothing: an empty, truncated or
left-by-the-previous-protocol file holds nobody. A rollback requires the same stop of participants and a
check of the state protocol.

Review gates use a disposable admission root with the same memory/CPU/scratch/concurrency
limits. Isolation of the check does not activate the v2 registry or host policy on a running node.

## Confirmed boundaries

A process lifetime is pinned by `observeProcessInstance` on Linux/Darwin; an injectable
`readProcessIdentity(pid)` may provide a measured native identity. A live foreign PID and unavailable
observation hold the slot: only proven absence, another boot epoch or another
lifetime of the same PID releases it. Native Mac parity is not qualified by a check of the branch with
fixtures.

The lock file outlives its holders. Its mode is exactly 0640 regardless of the creator's umask: the
file's owner sets it through its descriptor after opening (with umask 077, `open` would give 0600 and
close the group out). The window between creating the file and this `fchmod` is microseconds; a second
UID that opens the file inside it gets `EACCES`. A second UID from the file's group reads it and takes
the lock through a read-only descriptor (`flock` does not require writing), without rewriting the trace;
a UID outside the group gets `EACCES` at once, not a timeout. A service whose unit mounts the tree
read-only (`ProtectSystem=strict`) gets `EROFS` even as root and takes the lock the same way, which is
how the read service follows the log of an application. Confirmations are the
`kernel-file-lock.test.ts` tests: a real UID 65534 and creation under `umask 077` in a subprocess.
Running two UIDs without a common group is not qualified.
The registry atomic writer keeps exact 0640 itself. The consumer does not perform a path chmod over the
lock.

The envelope on Linux/systemd sets the memory/CPU bound of the process tree. The slot applies only to
connected launchers: unmanaged SSH/editor/root processes are not covered. A cgroup is not a security
sandbox. Scratch is checked by measurements and gives a soft ceiling; writes outside and growth between
measurements are not denied. The shared host installer remains the only owner of the hierarchy; this
library does not create a second writer for systemd slice drop-ins.

`measureDirectoryBytes` from the package is used for scratch admission and
observation. One scanner ignores the directory/file links it finds and checks the directory
identity before and after enumeration and member reads; a strict IO/type/identity failure keeps the cause
and refuses instead of returning zero or a partial measurement. The size of a run that is writing is
walked again, three times at most, when an entry inside became a link under the walk: an installation
replaces its packages that way. A change of the root and an unreadable directory refuse at once. The root and the ancestors are trusted
capabilities: portable pathname IO is not a descriptor-isolated sandbox against hostile
replace-and-restore races. These are logical bytes and a soft measurement, not physically reclaimable
space and not an atomic snapshot of a changing tree.

The host policy passes preflight at its installer: measured resident peaks, a separate login/control
reserve, editor tools, transient workload budgets and effective ancestor capacity. The sum of sibling
ceilings does not by itself prove a physical reserve. One coverage inventory of all
participants and a migration of the existing writer are needed; unknown paths refuse qualification
rather than being counted as protected. Numeric ceilings and MemoryHigh are not chosen without
representative peaks.

## Preflight of the single host installer

The installer keeps one inventory: process entrypoint, UID, lifetime class, current unit/cgroup,
target parent, admission participant/version/root, measured peak and the source of the measurement.
Login/control, resident services, editor tools and disposable builds are different classes.
An unmanaged/root entrypoint remains an explicit uncovered path until an owner placement is assigned.
A missing peak or an unknown entrypoint does not turn into zero consumption.

For each branch of the hierarchy the effective limit and the current usage of all ancestors are checked.
Availability is the minimum residual capacity along the path, including physical available memory;
one ancestor's residual is not summed again for each child. The installer separately
checks that simultaneous resident/editor/transient demands leave the measured
login/control reserve. Sibling ceilings exceeding physical RAM do not by themselves pass this
check. CPUQuota and soft scratch are checked separately; swap is not counted as RAM.

The migration has two independent boundaries: the versions of the shared registry and the provisioning
hierarchy. The single installer first pins the inventory and the target policy; all launchers stop
new admission. It waits for whole-tree-empty of all active scopes and for the absence of a registry lock,
checks the protocol compatibility of all participants and saves the previous configuration.
An unconnected old writer blocks the transition. After quiescence the installer applies one
hierarchy and the shared root, re-reads the actual effective units/drop-ins and only then
resumes admission. A rollback passes the same quiescence boundary. No live session
is moved or silently given a new ceiling.

Qualification checks concurrent admission, descendant overshoot, cancellation/crash,
release of the slot and independent SSH/control/serving reads before, during and after the offending
scope. Such an isolated control qualifies the envelope; full host qualification additionally
requires all real launcher participants, unmanaged coverage and representative peaks.
This SDK creates no automatic provisioning writer or measured numeric ceilings.

See also [release acceleration](release-acceleration.md) and
[consumer breaking changes](../../packages/sdk/CONSUMER_BREAKING_CHANGES.md).

## Disk reserve and the managed frozen installation

The settings `run-disk-reserve` (bytes, such as `30000000000` for 30 decimal GB) and `install-cache`, an
existing canonical absolute cache directory, are set on the node. They are not activated by
installing the package. RAM/headroom/cgroup enforcement is kept independently of disk admission.

Under the shared admission lock the engine measures the `statfs` of the **scratch filesystem**, saves
its device identity and the full scratch allocation. A new run requires:

```text
freeBytes >= run-disk-reserve + sum(held bytes on this filesystem) + requested scratch bytes
```

Bytes of other filesystems are not summed. Issued allocations are subtracted in full,
including when part of them is already written: this is a conservative margin, without trusting an
estimate of the remaining consumption. An unknown active allocation with the reserve enabled is
`run-admission-disk-unverifiable`; a shortage is `run-admission-disk-insufficient` with the exact
filesystem/free/reserve/held/requested/required bytes. An IO failure yields no admission.
The guard re-checks the filesystem before the payload and measures the current free reserve
during the run; losing the reserve yields `run-workload-disk-reserve-exceeded`.

For a full install→build, the consumer adds to the existing SDK/installed request:

```json
{
  "install": { "boundaries": ["/tmp/example-workload/project"] }
}
```

A boundary is a workspace root with its own regular `bun.lock`, entirely inside the declared
scratch. All boundaries are checked before the first installation; a workspace subdirectory without
its own lock cannot lead to a prune of the parent source tree. The engine runs
`bun install --frozen-lockfile`, checks that the lock bytes are unchanged, then `bun prune`,
checks the lock again and starts the main payload. On an install failure prune is not called;
on a prune failure the payload is not started. Prune gets no production/omit/filter flags.
Install diagnostics go to stderr; binary stdout remains the payload channel.

The managed install uses the node-declared cache with an automatically held `writer` lease;
without a declaration, its own temporary cache under `scratch/node_modules/.cache`.
This cache is deleted after a successful installation; primary/cleanup failures are kept separately.
After a failure it stays inside the disposable tree until the owning cleanup: the absence of
runner cleanup evidence does not allow deleting a cache under a potentially live writer.
The managed install explicitly sets `BUN_INSTALL_GLOBAL_STORE=0`: this contract does not activate the
global virtual store and does not implement its GC. Workspace/dev/optional/native/patch dependency
retention belongs to [the standard Bun prune](https://bun.com/docs/pm/cli/prune).
A shared store requires a separate consumer pilot under
[the Bun contract](https://bun.com/docs/pm/global-store), including long-lived references.

The cold release candidate, the isolated local-check candidate and the direct source-gate workspace
use the same managed install/prune for an exact declared `bun install --frozen-lockfile`.
On the operator's machine — the local check, the direct source gates and a producer's build — the
install keeps the packages it downloaded in the user's install cache between runs
(`~/.cache/stitchdevkit/install-cache`, `packages/sdk/release/src/build/operator-install-cache.ts`).
It used to start from an empty cache it deleted afterwards, so every release downloaded every package
again: 61 and 69 s of two releases of one consumer, 19 minutes apart, with the same `bun.lock`. With
the packages already held, Bun links them instead (the same monorepo: 13.3 s from an empty cache, 2.5 s
from a warm one on a Linux node), and the tree it builds is still the one the frozen lockfile names.
Installs hold the cache shared. Bun's cache only grows, so it is started again after eight distinct
lockfiles, and when it takes more of the disk than the setting `release-install-cache-limit` allows
(2 GiB unless set). The size is measured after every install, so what lies on the disk between installs is
within the limit. Both happen only while no install holds the cache: the reset asks for it alone without
waiting, and the last of several installs to finish finds it idle. A project whose own packages are over the
limit downloads them for every install; raise the limit on a node that has the room. The node's own release install keeps its
leased cache below.
Custom install commands keep their declared semantics; automatic prune does not extend them.
An editable development source and an active serving workspace are not disposable boundaries.

Maintenance is connected through an existing `node-workload-run` request with
`cacheAccess: "maintenance"`; install writers get `cacheAccess: "writer"` automatically.
Both kinds of lease exclude each other and other writers on the same canonical cache.
Both are held until a proven whole-cgroup cleanup, including cancellation and a supervisor crash;
an unverifiable scope does not give up the lease. The cache must be on the reserved scratch filesystem:
otherwise `run-admission-cache-filesystem-mismatch`. An identity replacement before the payload is a
refusal. The payload gets this cache's `BUN_INSTALL_CACHE_DIR`. Cache deletion semantics, including
the check of live global-store links, stay with the maintenance owner; admission does not allow
deleting data and does not prove the absence of serving references.

Before activation the operator drains the participants of the old registry, updates all node
launchers to one contract generation and moves finite install/build/maintenance
to `runNodeWorkload`/`node-workload-run`. A process-slot-only `nodeRunAdmission` with a declared
disk reserve refuses with `run-admission-resource-scope-required`: a supervisor lifetime does not
prove that all writers have finished. Uncomposed install/retention processes are not coordinated by this
contract and must be migrated **before** activation.

The reserve is an atomic admission and a periodic observation, not a filesystem quota.
Writes between checks, consumption by other processes and writes outside the declared scratch/cache
cannot be strictly forbidden by this mechanism; a hard reserve requires an owning filesystem
quota. The shared cache is accounted on the same filesystem, but its growth outside scratch is not
separately bounded by a per-directory quota. Do not pass admission evidence off as proof that
the physical disk cannot be exhausted by arbitrary external writes.

## What DevKit leaves on disk and how it is seen

Bun unpacks a package into `.<hash>-<n>.<name>` in a temporary directory (`BUN_TMPDIR`) and only then
moves it into the cache; an installation stopped between these steps (a deadline, a kill) leaves the
directory there. In `/tmp` nobody accounts for it. So every installation DevKit starts gets a temporary
directory inside something that is deleted together with it:

- the managed frozen installation (`runManagedFrozenInstall`) — `node_modules/.cache/bun-temporary`
  inside the disposable scratch;
- the installation during a consumer update — `bun-temporary` under the transaction's staging root
  (`update-stages/update-stage-*` in the node's update state directory, outside the consumer tree),
  which is deleted together with it and remains only after an incomplete rollback; the path is named in
  the error. A staging root inside the tree is forbidden: an unpacked git dependency is thousands of
  untracked files that Git and the editor see.

Run directories (the other `acquireRunScratch` prefixes) lie under one account root
`<tmpdir>/stitchdevkit-<uid>` (mode 0700) and are removed with the run; those left by a killed run are
removed by the next run of the same prefix. The owner is recorded in the `.run-scratch-owner.json`
marker as a pid and a `ProcessInstance` (boot, namespace, start tick), and `probeProcessOwner` decides:
the pid is gone, another boot or the pid is taken by another process — there is no owner; the identity
is not established — the directory stays, and the reason is written to stderr. A run as root for a gate
account takes scratch in that account's root (`owner`), so the account can enter it and remove the
leftover. The project preparation cache is bounded by the project's `prepareCache.retainedEntries`, and
the `prunePrepareCache` pass removes old entries.

`bun run status` prints a `devkit footprint` line: the number and size of run directories (entries of
the accounts' scratch roots) and of DevKit unpack directories (`.<hex>-<n>.stitchdevkit`) in the
temporary directory (unpacks of other packages separately, `foreignInstallDebris`), the size of the
`~/.cache/stitchdevkit` cache. A place that could not be measured makes the line `unknown`, not a smaller number.
The same measurement without changes on disk is returned by `bun scripts/status-footprint.ts --json`
(schema `devkit-footprint/v1`; roots the reader cannot list are named in `unreadableRoots` and are not
counted as empty); it has no command that deletes.

## Native retention of run scratch

`acquireRunScratch` holds a shared kernel flock on the actual child directory before returning it. The descriptor remains open throughout use and cleanup; normal exit, cancellation and process death release it. Native systemd-tmpfiles retention may target the account root because its cleaner skips locked child directories. The age rule is DevKit's too: the Linux node installer writes `/etc/tmpfiles.d/stitchdevkit-scratch.conf` with `e /tmp/stitchdevkit-<uid> - - - 72h` for root's scratch root and every `/tmp/stitchdevkit-<uid>` owned by the uid it is named after (`host-apps/install/scratch-retention.ts`), and the system's own `systemd-tmpfiles-clean.timer` applies it. A directory of that name owned by another uid is not aged. The SDK ProcessInstance marker and liveness sweep remove what dead runs left sooner, on the account's next run. A marker alone does not protect a directory from native age cleanup. Native retention is qualified on Linux; the shared lock primitive also supports Darwin, which has no systemd-tmpfiles.
