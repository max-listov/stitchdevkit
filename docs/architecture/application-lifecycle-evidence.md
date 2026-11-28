---
title: Application lifecycle evidence
description: Correlated application stop-to-ready attestations, independent of supervisor timing and sampled availability.
type: architecture
status: active
created: 2026-08-31
updated: 2026-08-31
---

# Application stop-to-ready evidence

Three different measurements remain independent:

| Evidence | Authority | Meaning |
| --- | --- | --- |
| `processActivation` | supervisor/engine | Process activation operations and binding transitions |
| `availability` | continuous probe observer | Sampled externally observed availability at its declared resolution |
| `application.stop-ready/v1` | application attestation, correlated by DevKit | Predecessor admission stopped until successor became ready, for one process role |

None substitutes for another. In particular, absent application evidence is unknown, not zero.
This is a library boundary, not automatic instrumentation of existing applications: an old runner,
an application that exports only its latest snapshot, or a process with no lifecycle producer
cannot supply this measurement. No polling of consumer files, databases or notification prose is
performed. Existing application-state publication and continuous probes keep their own semantics.

## Producer and correlation

The public exports of `stitchdevkit/release` are:

- `ApplicationLifecycleBoundarySchema` / `ApplicationLifecycleBoundary`: one
  `application-lifecycle-boundary/v1` with kind `admission-stopped` or `ready`.
- `ApplicationLifecycleUnavailableSchema`: explicit unavailable/not-exported/retention-gap evidence
  retaining its producer identity.
- `ApplicationStopReadyInputSchema`: the predecessor/successor pair and termination class.
- `correlateApplicationStopReady`: pure validation/projection against an exact engine attempt.
- `publishApplicationStopReadyEvidence`: bounded durable publication for an already terminal attempt.
- `ApplicationStopReadyEvidenceSchema` and `ApplicationStopReadyEventSchema`: typed reader contracts.

A producer records the actual application admission and readiness boundaries, not the start of a
supervisor command or receipt arrival. Each record carries application/process/role, invocation UUID,
attempt UUID, release SHA, declaration/passport/runtime-manifest digests, application epoch ID, PID
and the supervisor's typed process birth identity. The lifecycle coordinator must bind its operation
to that invocation/attempt when capturing the boundaries; it must not relabel a historical snapshot
afterwards. DevKit rejects a source record bound to another invocation, attempt, role or process.

`source.kind = application-attestation` deliberately identifies the trust boundary: DevKit proves
correlation, not that an arbitrary producer's admission claim was truthful. No independent probe or
supervisor measurement is represented as application testimony. The producer is local authorized
application/lifecycle composition; this publisher is not a new remotely exposed write operation.

`clock.domain = host-monotonic/v1` uses milliseconds in the same host boot UUID. Epoch clocks that
declare monotonic start time must name that boot too. Different boots, reversed times, unknown
process birth clocks, or identical process epochs cannot yield a clean measured interval. Wall-clock
`occurredAt` is retained and checked against the exact attempt window, never subtracted for duration.

The coordinator publishes the final pair using the existing durable attempt, not the mutable latest
attempt or a SHA-only receipt:

```ts
import { publishApplicationStopReadyEvidence } from 'stitchdevkit/release';

const record = await publishApplicationStopReadyEvidence({
  runtimeRoot,
  sha,
  invocationId,
  attemptId,
  processName,
  role,
  evidence: {
    schema: 'application-stop-ready-input/v1',
    termination: 'clean',
    predecessor: capturedAdmissionStop,
    successor: capturedReady,
  },
});
```

The publisher reads only owner attempt/manifest artifacts. It verifies release roots, raw canonical
manifest digest, passport/declaration digest and declared process role before writing. Selective
skips are `not-applicable`; first boot has no predecessor and remains unknown. Forced/crashed stop,
missing/incompatible source and clock failure retain explicit reasons and `durationMs: null`.
Rollback and same-SHA retry use their own invocation/attempt and process epochs, never a prior pair.

## Durability, reads and bounds

Input is limited to 16 KiB; each side holds at most one boundary. Owner attempt reads are capped at
4 MiB and manifest reads at 1 MiB, regular-file/no-symlink at the final component. No release-tree
scan is performed. Publication serializes the final claim with a kernel lock and fsyncs the journal
entry and index. It is idempotent by invocation × attempt × process × role. Conflicting second final
claims are refused; wait for the final pair before publishing, rather than publishing a provisional
unknown and later overwriting it. This never edits a verified receipt or changes a production verdict.

The record uses existing owner journal retention and its explicit expired-cursor result. It is
indexed by the unchanged authorized `node-release-observation-read` operation, including the resident
reader and compatible client. There is no additional caller path, shell command or grant. Node
readers must be at least 0.62.42 before writers publish this new event type; existing compatible
clients preserve its versioned event payload. Older release lifecycle/verified events retain their
schemas and values; this patch does not add fields to their strict payloads.

The consumer adoption boundary remains explicit: applications must capture real lifecycle signals
and use the exported contract. This release supplies the primitive and its authorized reader, not
a claim that uninstrumented consumers already produce measurements.

## Activation-time composition

`ReleaseProcessContext.activation` and post-activation `ReleaseProbeContext.activation` carry an
immutable `ReleaseActivationAttempt`: invocation ID (nullable when none was supplied), attempt ID,
unique activation ID, target SHA and purpose (`activation`, `rollback` or `recovery`). The engine
creates this tuple before entering activation. Same-SHA retries have distinct attempt and activation
IDs. Independent verification has no new activation context; it cannot relabel a past boundary.

Standard `createPm2Supervisor` accepts `applicationLifecycle: { timeoutMs, prepare }`. Before any
selected-process delete/start/reload, it calls the bounded coordinator with the exact predecessor
epoch and successor identity, including raw manifest/passport/declaration digests. These identities
come from the exact bound release roots, not `current` or a latest-attempt lookup. Unselected/skipped
processes are untouched. A missing old producer/passport is represented by a null predecessor;
first adoption must not invent an old boundary. No invocation means no capture context.

The coordinator's `prepare` arms the application's existing authorized control channel; it does
not assert that admission has already stopped. It receives an AbortSignal and must respect it.
A timeout or rejected preparation fails before mutation. DevKit does not invent a consumer endpoint
or replace its lifecycle implementation. This is a supervisor option, not a wrapper around the
supervisor. Generation-scoped handoffs receive the immutable successor environment in
`ReleaseProcessActivationInput.applicationActivationEnvironment`; their startCandidate/startFinal
capabilities carry that environment to the generations they own.

For ordinary PM2 start/reload, the adapter passes `DEVKIT_APPLICATION_ACTIVATION_CONTEXT` itself.
It is a bounded map of selected process names to immutable successor contexts. The application
parses its own entry with `readApplicationActivationContext(raw, processName)`. Disabled capture
passes an empty map, preventing an old PM2 environment value from becoming a new attempt's context.
No secrets or caller-selected paths are part of this payload.

`createApplicationLifecycleCapture({ processName, releaseSha, producerId, epoch, clock })` provides
`arm(context)` and `capture()`. Arm it with the predecessor control request or the successor's
startup context. Call capture at the real admission-stopped/ready callback. The epoch and host
monotonic clock are supplied by the application's actual lifecycle producer; DevKit never
substitutes engine wall time or supervisor command timings. Capture checks the armed process epoch,
consumes the context, and emits the existing boundary contract. Competing contexts are refused,
not latest-wins. Publish the collected pair only after the exact attempt becomes terminal.

For PM2 fork-mode producers, the supervisor passes its `pm_uptime` to the child environment.
Use the validated positive integer from that value for `epoch.startTime` with
`{ status: 'known', domain: 'unix-epoch', unit: 'milliseconds' }`, and the real child PID.
Do not replace it with the time application code started: even a few milliseconds differ from
the supervisor's process identity. The application's epoch ID remains its own startup identity.
The isolated PM2 acceptance compares the child's PID and inherited `pm_uptime` with the actual
post-activation supervisor snapshot. If that value is absent or invalid, do not claim a measured
interval. The separate `clock` callback must still sample the genuine host-monotonic clock and
boot identity at the lifecycle boundary, not PM2 wall time.

Explicit rollback gets its own attempt and target-release context. Automatic recovery has a
distinct activation ID and `purpose: recovery`; its boundaries cannot be published as the failed
activation's stop/ready pair. The capture helper refuses that substitution: recovery needs
independent evidence, and missing boundaries stay unknown. A same-process selective skip likewise
produces no synthetic stop/ready event.
