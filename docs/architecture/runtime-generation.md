---
title: Own runtime generation and strict descriptor verification
description: Each generation's own environment and boot declaration, PM2 and systemd, strict verification of the retained descriptor, and rollback.
type: architecture
status: active
created: 2026-10-02 17:03 +07:00
updated: 2026-12-07 11:00 +04:00
---

Every release stores `runtimeGenerations` in `.release.json` and in the rehearsal receipt.
The descriptor contains the source SHA, a separate digest of the declaration, the permitted process env
references, the required state paths, database names, the managed identity and the exact boot:
executable, interpreter, args, cwd. On the node, releaseRoot/stateRoot are added; the values of
issued database secrets are not written into the descriptor. The environment values of the previous
process are kept in the process binding and are verified against its descriptor.

Adding, removing or renaming statePathsEnv in the next source changes the
candidate's contract. A running predecessor is verified against its own declaration;
rollback uses its environment and boot. Its observed env names do not become
the new allowlist. A foreign SHA/root, a missing required name, an unexpected name,
changed args/executable/cwd remain reasons for refusal before any serving mutation.

## Consumer declaration

A PM2 process may declare `wireServices` through the shared `WireServiceSchema`: service id,
the canonical relative descriptor inside the immutable output, endpoint and the name of the socket environment variable.
The list is optional without a default: an absent field keeps the bytes and digest of the previous generation.
Managed boot uses the same contract; role remains its additional field. Instead of the full
form, a process may name a kit package (`{ kit, projectId }`): the generation stores the request, and the explicit form
is supplied each time by the manifest of the kit installed in that generation's release root, so the socket, environment and
declaration agree at start, publication and withdrawal.

The generation stores the declaration, and the socket is derived from the SHA, the issued stateRoot, the process name
and the full service contract. Additional release binding fields and issued secrets are not part
of the socket identity. The full Unix pathname is limited to 103 UTF-8 bytes; the directories are private and
belong to the owner of stateRoot. The descriptor cannot overlap runtimeStatePaths.

The generic PM2 lifecycle checks policy/output/ownership before stop, waits for a real listener,
publishes after the canonical readback and before the current switch. Stop, partial maintenance, initial recovery
and retire use the authenticated stored generation; a retire retry verifies it even when the PM2 row
is absent. A shared node lock serializes declare/withdraw together with the comparison of the
socket/endpoint/descriptor digest. A foreign successor declaration is not removed. A fully
observed failed candidate is restored by the ordinary automatic rollback without weakening the
partial-start guard. Example and refusal boundaries: `packages/sdk/release/README.md`, section
`Wire services of a PM2 process`.

```ts
const process = {
  name: 'web',
  executable: 'services/web/server.js',
  interpreter: '/usr/local/bin/bun',
  args: ['--port', '3000'],
  cwd: 'services/web',
  statePathsEnv: { NATIVE_CACHE: '/srv/example/state/build-cache/native' },
  stopTimeoutMs: 310_000,
  interpreterArgs: ['--bun'],
  environment: { NODE_ENV: 'production' },
  restart: { maxMemoryBytes: 1_073_741_824, minUptimeMs: 60_000, maxRestarts: 10, backoffMs: 100 },
  // Other process fields: outputs, logs.
};
const supervisor = createPm2Supervisor();
```

`interpreter` is the absolute path to the declared executable for a script entrypoint.
A native binary has no interpreter. PM2 starts a generation with an interpreter as a command
(`boot.launch: 'command'`, `pm2-launch.ts`): the program is the interpreter, the arguments are
`interpreterArgs`, the entrypoint and `args`, `interpreter: none`. PM2, given an interpreter by
name, loads the entrypoint in its own container through `require()`, and Bun refuses that to a module with
top-level await — the process crashes after the previous one has already been removed. A generation without `launch` was written
by an early DevKit or a historical supervisor: it is verified in the form in which it was started, and
the next release moves the process to the command form. The process snapshot names the entrypoint, not
the interpreter, and the release root boundary is checked against it. PM2 no longer accepts a consumer
`ecosystemFile`: DevKit creates a separate temporary JSON from the generation descriptor,
checks all selected bindings before delete/start/reload and deletes the temporary file.
The existing `managedApplicationRelease` PM2 runtime contains no ecosystemFile either.
Systemd stores the generation descriptor together with its own unit definition evidence.

`stopTimeoutMs` (optional, integer, 1…605 000) is the window the supervisor waits for the process to exit
after the signal. The bound and the name are the same as for `boot.stopTimeoutMs` of the systemd binding
(`contract/stop-timeout.ts`). PM2 receives the value as `kill_timeout` in the generated
`ecosystem.json`; without the field the file has no such key, and the PM2 daemon default applies
(the documented value is 1600 ms, changeable through `PM2_KILL_TIMEOUT`): DevKit does not
substitute a number of its own. The field is part of the `process` generation descriptor and of its digest, and a process without
the field is serialized as before, so its digest does not change. The canonical-definition check
(`pm2-definition.ts`) compares the `kill_timeout` that PM2 reports for the process with the declared one;
without a declaration there is no comparison, because PM2 does not expose its own default as a setting.
A divergence is `definition-drift` and a reconcile. A systemd unit does not read the process field: its bound
stays in `boot.stopTimeoutMs`. An application that drains work on a signal for longer than 1.6 s
(durable jobs, a queue) declares the window here, otherwise PM2 kills it before the drain ends. `release:check`
names every PM2 process without the field with the line `⚠ <process> declares no stopTimeoutMs: PM2 kills it
1600 ms after the stop signal`: this is a warning, not a refusal, because only the project knows
whether it drains work on a signal.

`environment` holds the static values the process reads (for example `NODE_ENV`). They are part of the
`process` descriptor and its digest, the binding carries them with the declared values, and the binding check
refuses if the process has a different value. So only what may stand in source belongs here:
a secret lives in the node's env file. A name that the engine or the node fills in (release variables,
`stateRootEnv`, `statePathsEnv`, `portEnv`, database names) is rejected by the project schema.

`interpreterArgs` are the arguments of the declared `interpreter` before the entrypoint (`--bun`). Without
`interpreter` the field is rejected. In the boot descriptor they are stored as `interpreterArgs`; a generation
started as a command passes them to PM2 first in `args`, a generation without `launch` passes them as
`interpreter_args`, which PM2 reports as `node_args`. `pm2-definition.ts` compares both forms.

`restart` says when PM2 restarts the process on its own: `maxMemoryBytes` → `max_memory_restart`,
`minUptimeMs` → `min_uptime`, `maxRestarts` → `max_restarts`, `backoffMs` →
`exp_backoff_restart_delay`. The units are the ones in which PM2 reports the values, so the comparison of
the canonical definition needs no conversion; an absent field leaves the PM2 default. A systemd unit
sets launcher arguments and restart policy itself, and a process under systemd with `interpreterArgs` or
`restart` is rejected by the schema.

## Generations without a descriptor

Every retained or serving generation must have `runtimeGenerations` in its own
`.release.json`. A missing or invalid descriptor raises `Historical runtime generation
is unproven` before serving processes change. The next candidate's declaration and a local
additional record do not replace the proof of a generation. The only exception is a new
candidate of the same SHA/root whose metadata has not been written yet: the descriptor is created from its
own declaration and then stored by the ordinary engine.

## Verification

`bun scripts/runtime-generation-conformance.ts` packs the package, installs
the archive into a separate consumer and checks resolution outside the source workspace. The list of the lane's
tests is described once (`scripts/runtime-generation-lane.ts`), and the run uses `--parallel=<n>`
workers (by default as many as coverage uses). The packed variant of the tests is obtained by
substituting literals, and every substitution must find its literal exactly once:
a stale literal stops the lane instead of silently running the sources. Controls
check PM2 and systemd historical env/boot, add/remove/rename, negative args/cwd/executable,
rollback, refusal of missing/tampered generation descriptors and that the original failed receipts stay unchanged.
An additional full engine control runs `runRelease(auto)` through the archived SDK:
old env/boot → new required cache in build/runtime → refusal of the post-activation
probe → native rollback of the exact old env/boot. It checks that the generation
digest matches in metadata and receipt, the exact owned manifest digest, and that the lifecycle receipt
and the archived failed attempt stay unchanged. `runRelease({ command: 'verify', sha: expectedActiveSha, ... })` uses the owning
fresh verifier and issues a separate verified attempt;
the original failure is not rewritten. Systemd host actions in this control are replaced by
an isolated driver; engine/filesystem/SDK are real. A real production rollout
remains a separate check of the published signed suite.

## Dependency-aware disruptive stop and systemd wave ordering

`process.dependsOn` names the services a process needs until its shutdown drain finishes.
The entire graph is validated before activation (for both PM2 and systemd). Stop waves put
dependents first and run independent stops concurrently; under systemd, rendered unit files also
carry sorted `After=<depUnit>` directives (without `PartOf=`/`Requires=`), and start/recovery waves
bring up providers before dependents. A retained registered dependent prevents stopping its
dependency. The effective stop graph includes both the next declaration and authenticated
predecessor runtime generations, so removing an edge cannot remove a running worker's requirement.

PM2 `stop` is followed by bounded readback before row deletion. Per-process evidence is carried
under the `delete` operation's `stops`: name, wave, original PID, start/completion timestamps,
exit code, journal signal and verdict. A bounded new daemon-log interval for the exact
name/PM2 id distinguishes SIGKILL even when PM2 reports zero. PM2 may label an explicit
`process.exit(130)` or `process.exit(143)` with a synthetic SIGINT: this journal field is
not proof of the requested signal. Missing, rotated,
ambiguous or oversized log evidence refuses. A failed wave never stops its dependencies;
partial stop evidence survives in the existing activation failure/rollback path. The daemon
journal must be readable. Declarations without edges, a stop policy or an admitted predecessor
stop window retain their existing mutation path. Timeout barriers come from the selected live
instances that passed admission; an unselected process or a restored successor's declaration
cannot supply the current predecessor's stop window.

Before lifecycle preparation, PM2 admission checks every selected live predecessor that a
reconcile/reload would stop. The intended binding and authenticated predecessor generation
determine the required window: their larger explicit `stopTimeoutMs` during forward activation,
and only the currently serving process's own declaration during rollback/recovery. The live
row must retain its exact PM2 id, PID/start epoch, cwd, launch definition, source identity and
native process instance. Retained generation metadata and output bytes are authenticated.

`inspect.predecessorStopTimeouts` records the read-only admission, including declared, effective
and required windows, native instance, row digest and refusal. A missing `kill_timeout` remains
`effectiveTimeoutMs: null`: the daemon's default was not independently read. Unknown or
insufficient windows refuse before application lifecycle, stop, delete, successor start or
current switch. Stock PM2 updates a live window only inside restart/reload, which already
signals the process; it provides no separate timeout setter/readback stage. Admission therefore
preserves the predecessor and reports `pm2-predecessor-stop-timeout-unproven` or
`pm2-predecessor-stop-timeout-insufficient` instead of attempting live policy adoption.

Accepted explicit windows use the ordered stop barrier with the exact expected row. Fresh
readback and native instance checks fence mutation after lifecycle/checkpoint callbacks and
before each stop/reload. Failure checkpoints preserve this optional evidence; historical
records without it keep their original shape. Interruption before mutation requires no timeout
restoration because admission does not write the predecessor's policy.

Zero is the default accepted exit code. An optional process `stopExitPolicy` of
`{ kind: 'signal-exit-code', codes: [130, 143] }` admits only those declared signal exit
codes; arbitrary nonzero, SIGKILL and conflicting readback still refuse. The policy belongs
to the authenticated frozen predecessor generation. A new declaration cannot retroactively
change the serving process. For an older generation, `predecessorStopPolicyAdoptions`
binds an explicit policy to its exact process name, SHA and generation digest. When that older
generation also omitted a runtime-writable subtree inside one of its outputs (such as Next.js
`.next/server/route-cache`) that held zero files at activation and was written only at runtime, the
adoption may additionally list `adoptedRuntimeStatePaths` (canonical normalized relative POSIX
paths that must also be declared in the successor process's own `runtimeStatePaths` and cannot
cover the process executable). Predecessor authentication across stop policy resolution, stop
timeout admission, predecessor restoration, predecessor maintenance preflight, database maintenance
quiescence and predecessor replacement re-hashes the predecessor's outputs omitting those adopted
paths and accepts the binding only when the resulting digest still equals the retained
`binding.outputs` bit-for-bit, keeping every byte outside `adoptedRuntimeStatePaths`
cryptographically verified. Wire-service descriptor verification (`pm2-wire-services`) stays
strict and does not apply `adoptedRuntimeStatePaths`. The SDK
authenticates retained metadata, boot definition and output bytes before issuing any stop.
The entry is retired by the full verification of the successor that replaced the adopted
generation (and declares both its own `stopExitPolicy` and every path in
`adoptedRuntimeStatePaths`), at activation or by a database maintenance recovery of that activated
release; a recovery that finds the successor restarted since activation leaves the entry declared.

Failed activation retains the observed stop records, captured predecessor bindings,
candidate-start and current-switch progress. `restoreStoppedPm2Predecessors` restores only
proven interrupted predecessor instances while the candidate has not started and current
has not switched. Providers start before dependents; untouched instances are fenced by
identity. An optional bounded readiness callback verifies the application before the next
dependent starts. Restoration neither activates nor verifies the candidate.

This orders shutdown only. It does not guarantee durable application work or measure public
availability: applications own their drain, and HTTP interruption needs an external sampler.

## One-time replacement of a predecessor with a known exit 1

An ordinary disruptive deploy may receive `predecessorReplacements` through
`--predecessor-replacements-file`. `capturePm2PredecessorReplacement(context, input)`
creates a request for the exact candidate SHA, process name, old SHA, generation digest,
PM2 instance digest and Linux native lifetime. Capture runs on the actual runtime node
and verifies the retained output bytes; a historical PID from a report is not a permission.
The request is not part of the project declaration and is not carried into the next release or recovery.
Capture refers to the final SHA after version naming/snapshot preparation. If
the deploy creates a different commit, the stale request refuses; the SDK does not carry it over to the new SHA.

`createPm2Supervisor` accepts `predecessorReplacementProbe` with `id`, `command` and
`timeoutMs` (100–60000). It is a read-only check of the durable resources the application owns.
The SDK appends the arguments `--phase before-stop|after-stop --process <name>`; exit 0 and
a single JSON `{"status":"clear"}` mean a measured clear. Busy, an unknown
state, an error, ambiguous output or a timeout refuse. All probes are checked before
the first stop wave, then before the stop of the specific predecessor and before the successor starts.

The permission applies only in an ordinary disruptive PM2 reconcile, with an exact fresh instance
and an available durable activation checkpoint. Rollback, recovery, zero-downtime and filesystem
activation do not apply it. Code 1 allows continuing only with consistent PM2
readback/journal and a real SIGINT. Exit 7, SIGKILL, an unknown journal and changed bytes
still refuse. `StopExitPolicy` stays as it was.

Before the stop, the SDK stores `pm2-predecessor-resources/v2`: exact native epochs,
PPID/PGID/SID topology, all groups of the observed bounded forest and the TCP
socket inodes it owns. The root leads its own isolated PG. An additional group has a live
session/group leader with ancestry to the root; the full membership of each group excludes foreign
members. Two consistent kernel slices and a check of native epochs protect the capture against
PID and topology changes. The SDK sends no additional signals and does not move processes.

The inherited cgroup v2 subtree bounds the check for new remaining processes. On entry to
capture, the exact foreign lifetimes present both in the first process
slice and in the first cgroup census are recorded once. A repeated capture does not widen this baseline. Before SQL or
the successor start, all captured lifetimes, groups and socket inodes must disappear; the whole
remaining membership of the subtree must match the original foreign epochs. A late `setsid`,
an orphaned descendant and adoption by a foreign subreaper do not grant permission to continue. A new
descendant even of an original foreign process refuses too: origin by the current PPID
is not enough. Cgroup path, inode/device, cgroup/mount/PID/network namespaces are checked;
an unavailable, changed or out-of-bounds census refuses.

The first full closure is stored in the owner checkpoint as
`pm2-predecessor-resources-released/v2`, bound to the capture digest and the owning activation.
Quiescence uses `pm2-maintenance-quiescence/v2`. The failure checkpoint keeps the already
proven closures until pre-mutation recovery; without a closure, restoration is forbidden.
Subsequent readbacks verify the certificate and the absence of captured resources, so new
successor processes after the proven zero point are not counted as old writers. A missing
or foreign certificate does not replace the initial census. Arbitrary cgroup migration, including
through a delegated cgroup, and ancestry lost before capture began are not supported.
The application proves its own DB/work ownership separately.

The departure of a TCP listener is proven by the disappearance of the captured socket inode. A new foreign inode on the same
port number does not belong to the predecessor and does not prevent quiescence; the availability of the new binding and
the successor's ownership of the listener are checked by reservation and runtime readiness. A surviving captured
inode refuses even after all captured process groups are gone.
An explicit predecessor replacement additionally requires the captured ports to be free before and after
the application `after-stop` probe: a foreign listener refuses before the successor starts with
`pm2-predecessor-replacement-port-still-listening`. This is an additional replacement condition, not
proof that the socket belongs to the stopped predecessor.
The same preflight runs before the durable recovery reservation: a port occupied at that moment
refuses without a write and does not consume the one-time recovery permission. Before the restart of each
stopped predecessor the preflight repeats, now under the reservation: a refusal starts nothing,
but the reservation stays consumed, as with any interrupted restoration — what follows
is inspection, not a blind retry.

A stop with exit 1 remains `failed/unclean-exit`; separate `replacement` evidence contains the
verified request, the owning attempt, the resource capture and the probe times. Stop/start progress
is written before continuing. The old shutdown log interval is kept in `predecessorLogOffsets`,
and successor errors are checked with a cursor immediately before its start. A full clean
HTTP drain is not claimed by this mode; the declared disruptive interruption is kept.

Recovery after a refusal before candidate start/current switch reads the actual failed candidate
checkpoint and requires the supplied evidence to match the persisted attempt. Resource release
is verified again. The reservation is written before the first restart: a repeated restore or an unknown
outcome of an interrupted restore refuses and requires inspection. A completed restore of another
attempt does not block a fresh retry with a new native capture. An old attempt is not restored
again, and untouched processes are kept. The successor passes the ordinary runtime/public probes;
the next release without a request uses the ordinary strict stop.

Completed maintenance journals of other SHAs are read for conflict admission through the shared
journal envelope. Historical process proofs remain opaque data: they do not
become v2 execution authority and are not rewritten. For an immutable recovered archive
the receipt checksum, pointer, source digests, backup, migrations and
verification SHA are still checked; the archived activation payload does not serve as a restart permission either.
An incomplete record without a verified recovery receipt, and a selected current SHA, require
the strict execution contract. An old active proof does not allow SQL or a restart to continue.
