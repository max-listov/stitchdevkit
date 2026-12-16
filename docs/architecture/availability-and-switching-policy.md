---
title: Availability measurement and switching policy
description: Standard availability measurement for HTTP services and the criteria for choosing between zero-downtime and disruptive switching.
type: architecture
status: active
created: 2026-12-05
updated: 2026-12-16 16:25 +04:00
---

# Availability measurement and switching policy

Every release switches serving traffic from the active generation to the candidate generation using
a declared `processActivation.targetBindingStrategy`: either `'zero-downtime'` or `'disruptive'`.
Availability measurement (`project.availabilityMeasurement`) observes the user-visible HTTP surface
across that switch so interruption is measured rather than assumed.

## Choosing between `zero-downtime` and `disruptive`

| Workload class | Recommended strategy | Availability measurement | Why |
|---|---|---|---|
| Stateless or dual-slot HTTP web/API application | `zero-downtime` | Required (`httpAvailabilityMeasurement`) | The candidate boots on its standby port behind the node's built-in Go `devkit-switch` ([`traffic-switch.md`](./traffic-switch.md), wired automatically by `createSystemdSupervisor`), passes health probes, receives the route, and drains in-flight requests on the predecessor before stopping it. |
| Static website (`createStaticSupervisor`) | `disruptive` (atomic symlink switch) | Recommended (`httpAvailabilityMeasurement`) or explicit `availabilityMeasurementNotApplicable` | Serving files switches via an atomic symlink swap with no process restart, so external probing verifies route continuity across the switch. |
| Single-instance HTTP service (`singleInstance: true` or `{ maxPauseMs }`) | `zero-downtime` or `disruptive` (behind switch) | Required (`httpAvailabilityMeasurement`) unless explicitly waived via `availabilityMeasurementNotApplicable` | Only one process instance runs at a time; the node's `devkit-switch` holds incoming requests under a bounded pause while the unit restarts in place, verifies HTTP readiness on `resume`, and lifts the pause on rollback so clients see bounded latency instead of 502 errors. |
| Background worker, queue consumer, scheduler or polling bot with no HTTP surface | `disruptive` | Not required (optional `availabilityMeasurementNotApplicable`) | No HTTP endpoint exists to sample; supervisor restart timing provides the upper bound when applicable. |

When one role calls another routed role of the same application over HTTP, send requests to
`http://<DEVKIT_TRAFFIC_SWITCH_ADDRESS>` with the target route's `Host` header instead of connecting
directly to the target role's loopback port so `singleInstance` pauses and dual-slot switches hold
or shift traffic instead of failing with `ECONNREFUSED`
([`traffic-switch.md`](./traffic-switch.md); for a step-by-step migration path covering project-owned
nginx vhosts and sibling `stage` rehearsal, see
[`traffic-switch-migration-playbook.md`](./traffic-switch-migration-playbook.md)).

For every target-binding handoff through `devkit-switch`, `processActivation.interruptionMs` is
recorded as `null` (`adapters/target-binding-handoff.ts`) rather than an assumed constant zero: actual
user-visible interruption and outage intervals are measured externally by `availabilityMeasurement`
(`serviceAvailability`).

A process that declares `exclusiveResource` (such as a single-consumer polling loop or single-writer
lock) cannot run two generations side by side; the release engine refuses overlap `zero-downtime`
for it unless it also declares `singleInstance` (using `devkit-switch` pause rather than a standby
instance).

## Reference configuration

### HTTP web application (`httpAvailabilityMeasurement`)

```ts
import {
  defineReleaseProject,
  httpAvailabilityMeasurement,
} from 'stitchdevkit/release';

export const project = defineReleaseProject({
  // ...
  processActivation: {
    targetBindingStrategy: 'zero-downtime',
  },
  availabilityMeasurement: httpAvailabilityMeasurement({
    probeId: 'public-home', // Must match a declared probe ID in project.probes
    targets: [
      { id: 'public-home', url: 'https://app.example.invalid/' },
      { id: 'public-health', url: 'https://app.example.invalid/health' },
    ],
    sampleIntervalMs: 500,
    preWindowMs: 2_000,
    postWindowMs: 3_000,
    timeoutMs: 30_000,
    requestTimeoutMs: 700,
  }),
});
```

Each sample is one `GET` per target on a kept-alive connection, as a browser or a proxy's upstream
pool holds one, and each attempt counts: a connection the outgoing process resets is an unready
sample naming `ECONNRESET`. The sampler does not use `fetch` for this, because Bun's `fetch` sends an
idempotent request again on a new connection when a pooled one is reset, and the reset a client met
would have been measured as a ready answer from the next process.

`requestTimeoutMs` is a deadline for speed, not for availability. A request that misses it keeps
waiting up to `answerBoundMs` (ten sample intervals within `timeoutMs` when not named, never less
than the deadline), and a ready answer in that time is a `ready` sample marked `slow` with its
answer time: the service was slow, not down, and the release says so apart from any outage
(`slowAnswers`, [release-observation.md](./release-observation.md#availability)). A refused or reset
connection, a wrong status or body, or no answer within the bound is unready as before.

A target that a local backend routes by name declares the headers each of its samples sends,
`Host` included (`{ id, url, headers: { Host: 'app.example.invalid' } }`), so the backend is asked
the way the proxy in front of it asks. The measurement takes no request function of the caller's:
one built on `fetch` would retry a reset and count two attempts as one, and what a target needs of a
request is said by its `headers`.

For an HTTP service that still switches disruptively while moving toward dual-slot cutover, declare
the same `httpAvailabilityMeasurement(...)` beside `targetBindingStrategy: 'disruptive'` so every
release receipt records the exact upper bound on user-visible interruption (`interruptionMs`,
outage intervals, and sample-grid resolution).

### Explicit opt-out (`availabilityMeasurementNotApplicable`)

When an HTTP-bearing stand genuinely cannot be probed externally (for example an internal-only stand
behind an isolated network boundary), declare an explicit non-empty reason:

```ts
availabilityMeasurementNotApplicable: 'Internal test stand without external HTTP reachability',
```

Declaring `availabilityMeasurementNotApplicable` alongside `availabilityMeasurement` or alongside
`targetBindingStrategy: 'zero-downtime'` is refused at project-declaration validation time.

## Automated checks (`release:check` and `devkit-doctor`)

Both `runPreDeployChecks` (`release:check`) and `devkit-doctor` evaluate declarations through one
shared policy function, `inspectAvailabilityMeasurementPolicy`:

- **Failed (blocking):** `zero-downtime` declared without `availabilityMeasurement`, or
  `availabilityMeasurementNotApplicable` declared alongside `availabilityMeasurement` /
  `zero-downtime`. `release:check` refuses and `devkit-doctor` reports a blocking failure.
- **Warning (non-blocking):** `disruptive` project exposing an HTTP surface (declared
  `runtimeManifest.routes`, static targets, `environmentNames.ports`, process `portEnv`, or
  `phase: 'public'` probes) without `availabilityMeasurement` or
  `availabilityMeasurementNotApplicable`.
- **Passed:** `availabilityMeasurement` declared, `availabilityMeasurementNotApplicable` declared
  for a non-`zero-downtime` project, or a background worker/bot with no declared HTTP surface.
