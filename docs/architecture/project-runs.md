---
title: Project runs
description: One node-owned lifecycle for project runs, system services, native apps, open targets and the iOS Simulator.
type: architecture
status: active
created: 2026-09-20 07:44 +07:00
updated: 2026-12-11 17:52 +04:00
---

# Project runs

`runtimeOwnerContract` is the canonical resident surface of runs. A persistent
`RuntimeDefinition` holds the policy, an immutable operation holds the accepted plan and the phase ledger, and the
observed identity binds an effect to the node boot, the manager scope and the start token. Project/repository
metadata is optional: a systemd unit, a launchd job or an installed `.app` gets no synthetic repo.

A live `RuntimeObservedIdentity` carries `startedAt`: the ISO UTC start time of the target itself, not of its
manager and not the time the snapshot was taken. An unknown time is `null`. The field is optional in the schema of
historical operation/plan records: the absence of a source does not rewrite stored records.
Every current adapter fills the field explicitly; the endpoint passes it on without parsing opaque keys.
Comparison of runs and fencing use only node/boot/target/startToken/managerInvocation;
whether the time can be measured does not change the right to stop.

Manager drivers are split by domain: `runtime/driver/systemd-driver.ts`, `pm2-driver.ts`,
`container-driver.ts`, `launchd-driver.ts`. A systemd service reads
`ExecMainStartTimestamp` of the main process; a socket reads `ActiveEnterTimestamp` of the target itself.
PM2 reads `pm_uptime`, a container `State.StartedAt`, a native `.app` `NSRunningApplication.launchDate`.
Launchd reads `ps lstart` for the PID of its job; calendar readings of systemd/ps are taken under `LC_ALL=C`
and `TZ=UTC`. Epoch seconds/milliseconds and calendar stamps are normalized to millisecond ISO UTC;
an empty, zero, malformed or unavailable reading gives `null`. Process/shell and Simulator
return `null` when their observation carries no absolute start time.

The installed owner connects external close to its observation registry and the shared driver.
The registry resolves an opaque address but does not replace reading the state: review and close call
`driver.observe` and compare the node/boot/manager/birth identity with the original observation.
A changed run requires a new listing and review. The adapter itself re-checks the identity
before the effect; the manager policy does not change, and no definition is created.

The capability `externalClose: boolean` reports whether the binding exists; a reader treats an absent field
on an old node as false. The list of target kinds and whether force is allowed stay in the driver
capabilities. Review requires `runtime-open`, close `runtime-control`, force close
`runtime-force`, always for the exact target. An intent lives for 30 seconds and becomes used
before the asynchronous read. Expiry is also checked after the read. Memory is limited to 1024 intents
(including replay tombstones); FIFO eviction and the TTL sweep only revoke the right, and a retry requires
a new review. An owner restart revokes all intents. The one-shot guarantee applies to an intent,
not to several independently confirmed reviews.

## Model and boundaries

- `process` and explicit `shell` use the birth-fenced process-group runner. The runtime child receives
  only allowlisted env; the values do not reach the catalog or the launch manifest.
- `pm2`, `systemd`, `container` and `launchd` delegate start/stop to the stock manager. An ordinary stop does not
  disable/unload and does not change the autorestart/KeepAlive policy.
- `macos-app` calls `NSWorkspace` through a static JXA bridge. A singleton start means
  ensure-running; a borrowed app is not closed by rollback. HTTP/TCP readiness is accepted only when the
  listener belongs to the app or its child, and stop checks that the same child is gone.
- TCP readiness is accepted only when the listening socket is held by a process from the process group
  that we started: the listener's inode is read from `/proc/net/tcp{,6}` and matched against the `fd` of the processes
  of that group. On macOS, which
  shows its table to no program of ours, the port is bound for a moment to learn whether anyone listens,
  and `lsof` names the listeners of our group.
  A foreign listener gives `foreign-listener` and a refusal with a named reason, not readiness.
  An empty process group is `foreign`, not "cannot check": the command on which the defect became visible
  (`/usr/bin/true`) manages to exit before the question, and "our group holds nothing" is exactly the
  answer that is needed while the port responds. `unreadable` remains a separate answer for `hidepid`
  and reads as "not checked", but never as "ours".
- `bindDeploymentPlacement` checks the root and all ports of a deployment under the locks of two registries.
  When a listener check is passed in, `decideDeploymentPort` skips occupied ports of the range.
  If no port could be assigned and the probe found listeners, `port-occupied` lists their ports.
- `url-file` is a fire-and-forget borrowed action: the end of a run does not close the browser/editor.
- `ios-expo` selects the exact Simulator and application birth; stop terminates the app, but not the shared Simulator.
- Discovery writes only `runtime-proposal/v1`. Admission, execution and one-shot external close are
  separate operations. External close requires an exact target grant, a short intent and a repeated birth
  check; success does not create a definition.

## Plan and recovery

Edges have `ready | completed`, `required | optional` and a timeout. Preflight checks refs, cycles,
driver/readiness capability and revision. The plan lists `reuse`, `start`, `restart`, `stop`, `keep-stopped`
or `blocked`, the exact identity digest and the wave; independent actions run no wider than `maxParallel`.

**The plan is derived from the DECLARED desired state, not from the observed one.** `desired: 'stopped'`
with a live target gives `stop`, not `reuse`, and `restart` under that intent legitimately means "stop and
keep stopped". Hence a consequence worth knowing before debugging rather than during it: a target brought up by hand
around the owner (`open -a`, `pm2 start`, `systemctl start`) has an observed state that
DIVERGES from its declared intent, and the owner behaves correctly here — it executes the
intent rather than chasing the observation. A restart of such a target looks like a driver defect (`succeeded`,
yet there is no start key) and is not one.

Therefore **acceptance must CREATE its initial condition, not inherit it**: before checking a
restart, it brings the intent to `running` through the owner. A check that inherits the state of the
machine measures that machine, not the behaviour under test — and errs in the direction where the one
who looks guilty is not the one who is.

The owner stores the accepted receipt before the effect. An unknown OS write after a crash is not repeated: recovery
marks the started phase `unknown`, and the consumer first does status/observation. A required failure
compensates, in reverse order, only the owned resources acquired by this operation; borrowed and
shared ones stay alive. A remote dependency remains only a read-only readiness fact: an injected observer
binds the result to the node/resource identity, a partition gives `blocked` before the local effect and
never becomes a right to stop the remote target. There is no shared distributed transaction.

Desired-state review uses a separate `transition-preview`: the owner builds the next definition and
an effect-complete plan from the current catalog revision, capabilities and observed identities, but writes
nothing. `transition-execute` accepts the digest of that preview, rebuilds it under the mutation
lock, first stores a resumable accepted operation, then CAS-updates the catalog, and only after
that admits the first system effect. An accepted transition contains definition/plan evidence:
a crash between the two durable writes completes on the next start, and a retry of the same request ID
returns the original operation; a stale revision or a changed identity does not start the effect.

Restart review uses a separate `restart-preview`/`restart-execute` pair. Preview raises the
definition revision without changing the desired state, builds a restart effect only for owned running
targets and keeps borrowed dependencies as `reuse` with their observed identity. Stop and the subsequent
start of one target hold one owner lock; the durable operation, idempotency and stale-preview
rules are the same as for transition. The capability response names in advance the target kinds where
`open`, `logs`, `restart` and `force` are available.

Automatic and fixed bindings use the same `deployment-reservations.json` as releases.
A runtime lease is bound to operation/action/binding, and an endpoint opens only when the exact
run ID, lease ID and declared host match. A reused fixed-port resource uses `leaseId: null` from the
immutable run, but only after phase `ready|reused` with an exact observed identity; an automatic binding without
a transferable live lease is blocked already in the plan. A live Linux process renews the lease; owner startup restores the
heartbeat through observation. An expired lease forbids Open and consumer binding, but does not become
free without an identity-fenced release. A cross-action environment binding is resolved from the exact
provider action/endpoint of the same operation before spawn; the URL/port is passed to the child, but the value does not
reach the catalog or the launch manifest. A released port goes through the shared quarantine.

## Service, paths and grants

Service: `stitchdevkit.runtime-owner`, revision `3`, ingress `/v1/runtime-owner`.

| Platform | Descriptor/declaration | Resident owner |
|---|---|---|
| Linux | `/usr/local/lib/stitchdevkit/services/stitchdevkit.runtime-owner.{descriptor.json,json}` | existing `stitchdevkit-node-read.service`, dedicated socket `/run/stitchdevkit/wire/runtime-owner.sock` |
| macOS | `~/Library/Application Support/StitchDevKit/apps/services/stitchdevkit.runtime-owner.{descriptor.json,json}` | `~/Library/LaunchAgents/com.stitchdevkit.runtime-owner.plist`, user-owned socket under app support |

Caller declaration lists exact `targets` and scopes:

- `runtime-read` — capabilities/catalog/plan/transition preview/restart preview/status/logs/observe;
- `runtime-open` — review external close and exact run endpoint `open`;
- `runtime-control` — start/transition execute/restart execute/cancel/graceful close;
- `runtime-force` — force close only;
- `runtime-edit` — register/update/remove/admit proposal.

Target authorization is repeated by resident owner after Wire routing. Operation follow-ups resolve
their definition before checking the target grant; a UI button is not authority.

Consumer imports `createRuntimeOwnerWireClient` for typed `list/search/propose`, side-effect-free
`previewTransition`, digest-bound `executeTransition`, `previewRestart`, `executeRestart` and
cancellable `observe`. The direct
`plan(id, revision)` → `start` path remains for an already admitted definition. The client owns
descriptor lookup, ingress and stream envelopes; every operation frame is parsed through the
published contract. `gap` remains visible and means recover through unary status rather than
polling. A stream that closes without its terminal transport frame is refused as truncated.
`logs` is bounded/cursor-based, rotated at 16 MiB and redacts every environment value handed to the
child.

On a real macOS host `devkit apps-install --runtime-owner-declaration <absolute-json>` stores
the validated caller/target policy in the node profile, publishes the descriptor/declaration and
atomically replaces the user-domain LaunchAgent. The receipt says `projected` for a staged root and
`active` only after `launchctl print` reports a running PID whose program is the exact versioned
`node-read-service`; `generation` names those installed bytes. Upgrade waits until the previous
label is absent and retries `bootstrap` once only for the bounded error-5 transition-race evidence;
`bootstrap` and `bootstrapAttempts` make that path visible in the receipt.

## Parity evidence

| Feature | Export | Fixture | Platforms |
|---|---|---|---|
| process/shell + none/TCP/HTTP | `createLinuxRuntimeProcessAdapter` | `runtime-owner.test.ts`, `project-runs.test.ts` | Linux |
| PM2/systemd/container/launchd | manager adapter constructors | manager identity/KeepAlive fixture | declared manager/platform |
| native app + server child | `createDarwinApplicationAdapter` | NSWorkspace/birth fixture | macOS |
| URL/file | `createOpenTargetAdapter` | fire-and-forget fixture | Linux/macOS |
| Expo/iOS | `createIosSimulatorAdapter` | fake `xcrun simctl` fixture | macOS |
| authoring/discovery/external close | `createRuntimeCatalog`, `createRuntimeExternalCloseOwner` | optimistic/review-only/stale-intent fixtures | owner-independent |
| DAG/recovery/receipts/events | `createRuntimePlan`, `createRuntimeOperationOwner`, `createRuntimeEventHub` | cycle/rollback/lost response/restart fixtures | owner-independent |
| exact provider binding/lease renewal | `createLinuxRuntimeProcessAdapter`, `renewRuntimePortLease` | `runtime-linux-process.test.ts`, `deployment-reservations.test.ts` | Linux |

## Readiness and a foreign listener

`connect` proves that the port responds. It does not prove that our process is the one responding, and the difference was
measured, not assumed: two fixture servers orphaned by an interrupted run kept
listening on the reservation range, and the next run read a command named `never-ready` as
`started`. That is a false green, and worse than an ordinary one, because what collapses next are the NEIGHBOURING assertions, and
the place that looks guilty is where it became visible, not where it broke.

The rule: the assertion "the port responds" is weaker than "the one we started responds", and the weak
assertion is not presented under the name of the strong one. The probe asks the kernel who holds the listener and
names the answer: `ready/ours`, `ready/unverified` (no owner was passed or `/proc` cannot be read),
`timeout`, `foreign-listener`.

The same rule already held for the neighbour: the `macos-app` adapter accepted readiness only when the listener
belongs to the app or its child. The Linux probe did not do this — the divergence between two implementations
of one rule is exactly where the defect lived.

Cleaning up a run is part of the mechanism, not politeness: a stop written in the body of a test does not run
on interruption, and deleting a directory has never stopped anyone. So the suite's `afterEach`
stops everything it brought up and **asserts** that none of the ports it used is listening any more.

## What the node sees, not only what it was told

`observed-targets` (`POST /targets/observed`, scope `runtime-read`) returns, for each driver, what
that driver finds running: the native name (unit, container, pm2 name), the addressable target and
`observationId`.

Why this is a separate operation and not an extension of the existing ones. All other listings go over what was
declared in advance — definitions, deploys, the application profile — so a target without a registry entry
was unaddressable, although the node beside it declared `logs` and `restart` as supported. The exact shape of the gap
is visible from inside the contract: `external-close-review` ACCEPTS an `observationId`, and there was nothing to issue it with.
Half of the mechanism was declared.

Three different answers instead of an empty list: `listed` — the driver looked; `unsupported` with a name —
the driver cannot enumerate; `unavailable` with a reason — the manager answered badly. An empty list
would mean "nothing is running here", and on a node with a dozen containers that would be a lie the
panel would draw.

This is not the publication of a ready internal list: each adapter answers about the target it was
NAMED, and the name came from the declaration. Enumeration is new work for each driver; in 0.142.0
`systemd` and `container` can do it.

An `observationId` lives for five minutes and gives no close for a stopped target: the identity of an observation is
evidence of one run, and a target that has not been stopped has none. The address is kept nonetheless, because
a person still reads the log of a stopped container.

There is no separate project-run service or policy store: a process run goes through the runtime owner;
what stays shared is the Linux process primitives (`project-run-process`, `project-runner`) and the node reservation
registry.
