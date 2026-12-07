---
title: Availability measurement and switching policy
description: Standard availability measurement for HTTP services and the criteria for choosing between zero-downtime and disruptive switching.
type: architecture
status: active
created: 2026-12-05
updated: 2026-12-07 11:00 +04:00
---

# Availability measurement and switching policy

Every release switches serving traffic from the active generation to the candidate generation using
a declared `processActivation.targetBindingStrategy`: either `'zero-downtime'` or `'disruptive'`.
Availability measurement (`project.availabilityMeasurement`) observes the user-visible HTTP surface
across that switch so interruption is measured rather than assumed.

## Choosing between `zero-downtime` and `disruptive`

| Workload class | Recommended strategy | Availability measurement | Why |
|---|---|---|---|
| Stateless or dual-slot HTTP web/API application | `zero-downtime` | Required (`httpAvailabilityMeasurement`) | The candidate boots on an alternate port/slot (`createSystemdTargetBindingHandoff` for systemd or `createPm2TargetBindingHandoff` for PM2), passes health probes, receives upstream cutover, and drains the predecessor without dropping requests. |
| Static website (`createStaticSupervisor`) | `disruptive` (atomic symlink switch) | Recommended (`httpAvailabilityMeasurement`) or explicit `availabilityMeasurementNotApplicable` | Serving files switches via an atomic symlink swap with no process restart, so external probing verifies route continuity across the switch. |
| Stateful HTTP service with an exclusive lock or single-writer port constraint | `disruptive` | Required (`httpAvailabilityMeasurement`) unless explicitly waived via `availabilityMeasurementNotApplicable` | The predecessor must stop before the candidate binds the shared resource; external HTTP sampling records the exact interruption bound. |
| Background worker, queue consumer, scheduler or polling bot with no HTTP surface | `disruptive` | Not required (optional `availabilityMeasurementNotApplicable`) | No HTTP endpoint exists to sample; supervisor restart timing provides the upper bound when applicable. |

A process that declares `exclusiveResource` (such as a single-consumer polling loop or single-writer
lock) cannot run two generations side by side; the release engine refuses `zero-downtime` for it.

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
