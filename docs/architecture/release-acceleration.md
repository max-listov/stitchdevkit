---
title: Release acceleration
description: Reduce release latency through one job, parallel dependency waves, persistent caches and selective activation without removing gates.
type: architecture
status: active
created: 2026-08-09
updated: 2026-11-24 22:51 +08:00
---

# Release acceleration

## Cache declaration and admission measurements

`defineWorkspacePrepareCache` receives root, id and statePath, reads the Bun workspace
membership and derives the keyFiles of manifests/lockfiles and the candidatePaths of node_modules.
`isolatedRoots` explicitly lists separate install boundaries. The inputs and outputs of generators
remain explicit `generatedInputs`/`generatedOutputs`; an arbitrary generated tree is not
derived from a package name. The declaration installs no dependencies and does not warm the cache.

`coldPrepare` means that install ran instead of restoring the prepare cache, not a
proven download-cache miss. The resource outcome separates `waitSeconds` and `runSeconds`
with the one-second precision of the shell guard, including when the memory peak is unknown.
`buildResourceClass` chooses a declared node policy class for a specific command.
Light checks may use a separate class only after the provisioning policy:
sum(memory × slots), CPU and tasks remain within the node's shared budgets. Assigning a class in a
consumer without the corresponding node policy is deliberately rejected rather than lifting admission.

If the whole node budget is already reserved by one class, a smaller limit is set
by the command, not by a second class:

```ts
{ executable: 'bun', args: ['run', 'check'], buildResourceLimits: { memoryMb: 256 } }
```

This is an example of the shape, not a recommended ceiling for an arbitrary check. The consumer
updates the whole pinned suite to 0.92.0 or newer and measures its workload with headroom
for growth; an old engine does not prove that the new field is enforced. The host policy does not change.
A reduced limit lowers the admission threshold but takes the same slot: with slots=1
there is no new parallelism. Undeclared CPU/tasks remain the class's ceilings.
A local check keeps developer feedback and states explicitly that node enforcement
did not run; the proof of the limits is taken by a separate release on the execution node.

Speed comes from removing duplicated orchestration and work, not from weakening checks.

## Critical path

`bun run deploy` performs one local plan/push, builds one checksummed runner/source/plan bundle,
transfers it over the existing SSH boundary and reads one terminal result. It does not wait for a
GitHub VM. `--actions` keeps the hosted job as an explicit observable fallback; there is no
repository-scoped self-hosted runner.

For Actions, production source/install/generate prewarm overlaps the hosted exact-SHA gate wave.
For direct releases, prewarm overlaps only gates explicitly declared `execution: 'source'`, run in
a fresh exact-SHA operator clone; sealed evidence binds the source tree, gate plan, toolchain,
runner and invocation before the target may reuse it. Gate execution retains a private
declaration/plan/environment snapshot captured before execution. Gate evidence is sealed from
that same snapshot; changes to the caller's objects cannot cover unexecuted commands.
All target-bound gates and lifecycle work remain on the target. The main lifecycle resumes that
candidate after typed evidence validates. Inside the
candidate, typed dependency waves run independent gates and builds in parallel. Persistent
Bun/build caches are keyed by declared inputs. A build cache declared `restore: 'nearest'` warms a
miss of its exact key from its newest earlier entry and keeps one earlier entry to restore from;
the attempt reports it as `{ hit: false, restoredFrom }`. That is right for a cache that validates
its own entries — Next.js's `.next/cache` — where a changed lockfile otherwise made the build cold:
130–197 s against 33–61 s warm on one project. `exact`, the default, builds cold as before.
A build cache declared `transfer: 'link'` travels between the node state and the candidate as
hard links, so a restore and a save write no file where both are on one volume; a file that
cannot be linked is copied, and `copy`, the default, writes the bytes each way. A linked file is
one file under the names of the saved entry, the candidate being built and the release that saved
it, which is right for a build that replaces the cache files it changes. The cache root records
what each entry held when it was saved (`.build-cache-entries.json`: path, size, modification
time); a restore compares the entry with the record first and removes an entry that differs, so a
build that wrote into a cache file where it lay and then failed costs the next build its warm
start and nothing else. Turbopack's persistent cache is such a writer (measured on Next.js 16.4):
it appends to `LOG` and `CURRENT` where they lie on every build and adds its tables under new
names, and with `restore: 'nearest'` those two files are shared with the earlier entry as well,
so one build that fails before the save costs both entries. Such a cache names those files:
`writtenInPlace: ['**/LOG', '**/CURRENT']`, globs of paths relative to the cache. A named file is
copied each way and every other file is linked, so the build appends to its own copy and no saved
entry changes; the declaration is refused on a `copy` cache, where it would mean nothing. On a
real Turbopack cache (824 MiB in 78 files, two of them written in place, 17 KiB) a copy took
0.7–1.5 s to restore and 1.3–1.5 s to save, and links with the two files copied 0.01 s each way.
An entry with no record is copied once and recorded. The attempt reports
`restore` and `save` on each cache as `{ transfer, files, bytes }` (with `inPlace: { files, bytes }`
for the files declared written in place, which are copied whatever `transfer` says), and the save is the
`build-cache-save` operation of `build-finalization`, beside `build-cache-restore`.
Selective releases build only
affected components, reuse verified immutable outputs and skip unselected PM2 processes. Runtime
caches live outside sealed output trees. Planned gates always execute after frozen install on the
immutable candidate or the hosted run driving the release. Local `verifySelf` evidence remains a warm developer cache and never
substitutes for that run. Acceleration therefore removes transport, install, build and activation
duplication without turning a local workspace result into production evidence.

## Guarantees retained

- exact remote SHA and checksum-bound source/runner/plan;
- frozen candidate install and full selected gates/builds;
- sealed immutable outputs with no activation rebuild;
- migration evidence and fail-closed preflight;
- atomic `current`, canonical process bindings and selective rollback;
- runtime/public probes plus fresh-process independent verification;
- machine-owned typed receipt and Actions audit summary.

## Modes and SLO

Direct SSH is the default path. `--actions` retains the hosted audit/fallback path and `--local`
uses the production checkout while preserving the same state machine. Backend-only warm target is
30 seconds and hard ceiling 60 seconds. Full warm backend/frontend target is 120 seconds and
ceiling 180 seconds. Production benchmarks, not estimated savings, decide acceptance.

The result derives an execution profile from actual candidate, prepare and build-cache evidence:
`warm-cached-release`, `cold-prepare-build`, `prepared-activation` or conservative `mixed`. Each
scope/profile has a bounded ceiling. A cold miss is judged against its cold ceiling rather than
mislabeled as a warm regression, and never receives an unlimited exemption. Transport, profile,
scope, limit and breach reason are stored together so production runs remain comparable. Missing
current cache evidence is `mixed`; only backward-readable historical calls without the new field
normalize to the legacy warm profile. Prewarm is preparation evidence, not sealed-candidate reuse.

`cold-prepare-build` was reached by a boolean, and one boolean cannot carry two unlike facts. A node
meeting a new lockfile pays once and its next release is warm; a node whose prepare cache costs more
to publish than the install it saves pays every time, and read as the first it stays on the loose
ceiling indefinitely while nobody notices it is never held to the warm one. `slo.coldPrepareReason`
separates `no-cache-for-this-key`, `cache-not-worth-publishing` and `preparation-too-cheap-to-cache`,
and `explainedByColdPrepare` is never granted to the second: that exemption exists for a cost paid
once, and a standing cost is not one. A permanently cold node says so in the human-readable line
rather than only in a field.

`explainedByColdPrepare` subtracts only the measured `install` and `generate` operations
from the receipt of the current run. Gates, builds, packaging and waits remain on the critical
path of the SLO. Missing operation evidence gives a zero discount, not the whole prepare stage;
the historical cost of cache/prewarm is not passed off as the cost of the current run.

The terminal result exposes the complete local and remote critical path. A digest-bound prepare
cache can reuse frozen dependencies or generated artifacts only after exact key and output checks.
Non-DB plans keep a typed zero-cost migration stage while skipping commands, and physical release
cleanup runs from a durable maintenance intent after success. PM2 and verification operations are
timed independently, while probes execute in deterministic dependency waves.

## Generate satisfaction in the direct source bench

The direct bench runs install and generate on an isolated candidate, and then
passes the generate command to the existing engine command satisfaction mechanism.
A source gate with exactly the same executable, args, cwd, resource class/limits
is satisfied by the command this bench already ran and does not run a second time.
Other args or memory limits mean another command; a matching gate name
is not enough. Satisfaction does not carry over between checkouts, invocations or env.

The profile fixture measures one run of an identical generate instead of two;
a negative control with a changed memory limit runs generate and the gate
separately. This is proof that repeated work is removed, not a promise
of a fixed speedup of a real consumer release. Target enforcement is kept.

## Node stage concurrency

`stageConcurrency` bounds command entry in each dependency wave of both gates and builds.
The executor reads the policy of its own execution context: source and target do not inherit
one another's node setting. An absent setting or execution context leaves waves unbounded.
Component gates, the monolithic project gate, all-gate qualification and local release-check
builds use the same scheduler. Local checks inherit a node limit only when run in its build
frame or an explicitly supplied execution context; calls without it retain the unbounded default.
A bounded wave still executes every independent gate and aggregates its failures; a failed wave
prevents the next dependent wave. Queued commands retain the command runner's cancellation
check before payload admission. Class slots and cgroup ceilings remain separate admission limits.
