---
title: Node traffic switch
description: The node component between the front proxy and the roles that moves traffic to a healthy new instance, drains the old one, holds requests while a single-instance role restarts, and updates itself by handing its sockets to its successor without losing a request, except one sent directly to it on an idle kept-alive connection at the moment the old process closes it.
type: architecture
status: active
created: 2026-12-08 13:00 +04:00
updated: 2026-12-27 15:31 +04:00
---

# Node traffic switch

A zero-downtime release needs someone to move requests from the running instance of a role to its
successor: prove the successor healthy, send new requests to it, let the old instance finish what
it holds, and say when the old one may be stopped. A role that cannot run twice needs its requests
held while it restarts instead of answered with 502. The traffic switch does both, once per node,
so a project declares a role with an HTTP port and writes no switching code.

The switch is `devkit-switch`, built from `traffic-switch/` at the repository root: Go, the
standard library only, one static binary (`CGO_ENABLED=0`). It is a plain HTTP/1.1 reverse proxy.
TLS, certificates and HTTP/3 stay with the front proxy before it.

```text
client ─TLS─▶ front proxy (nginx) ─HTTP─▶ devkit-switch ─HTTP─▶ role instance (host:port)
                                              ▲
                                  DevKit ─────┘ control socket (HTTP+JSON, /v1)
```

The project never talks to the switch's control socket. DevKit does, through the typed client
`packages/sdk/release/src/traffic-switch/client.ts`. Local application roles may send HTTP requests
to the switch's listening address via `DEVKIT_TRAFFIC_SWITCH_ADDRESS` (section "Role-to-role calls").
For a step-by-step migration guide covering project-owned nginx vhosts, sibling `stage` rehearsal
and availability verification, see
[`traffic-switch-migration-playbook.md`](./traffic-switch-migration-playbook.md).

## Process model

Both sockets belong to systemd. `devkit-switch.socket` holds the public port and
`devkit-switch-control.socket` the control socket; both are passed to `devkit-switch.service`
(`LISTEN_PID`, `LISTEN_FDS`, `LISTEN_FDNAMES`; the switch takes the descriptor named `http` and the
one named `control`). systemd keeps its own copy of each, so while a process of the switch comes or
goes, new connections and control operations wait in the sockets' queues instead of being refused.
Without systemd (a local run, a test) the switch listens itself on `--listen` and creates
`--control` with `--control-mode` and `--control-group`.

### Update: a handover

An update replaces the binary by one rename and runs `systemctl reload`. The unit's `ExecReload=`
is `devkit-switch handover`, which asks the running process over the control socket and returns
only with its answer, so the reload succeeds or fails with the handover:

1. The running process refuses every change from now on (`switch-handing-over`) and writes its
   state, so the successor reads all of it. A deploy in progress or a paused service refuses the
   handover first (`handover-busy`): the deploy would return to a process that no longer routes.
2. It starts the binary now at its path with its own arguments, passing the public socket, the
   control socket and a readiness pipe as descriptors 3, 4 and 5 (`DEVKIT_SWITCH_HANDOVER=1`).
3. The successor restores the state, takes the sockets, serves both, and writes `ready <pid>
   <version>` to the pipe. From then on both processes accept on the same sockets.
4. The predecessor tells systemd `MAINPID=<successor>` and `READY=1`, and waits for a
   `BARRIER=1` notification to come back, so systemd has read the new main PID before the old one
   leaves and its exit is never taken for the service's.
5. The predecessor stops accepting and leaves like a stopping process (below), except that
   WebSockets and streams keep running until its `--shutdown-timeout`: nothing waits for it to
   exit. At that deadline a stream gets its regular end and a WebSocket a close frame 1001.

A successor that refuses (an unreadable state, a binary that does not start, no ready line within
`--handover-timeout`, 15 s) is ended, the predecessor resumes taking changes, and the reload fails
with the reason (`handover-failed`). Either way the running process serves on as if nothing
happened, and the installer puts the previous binary back. A binary that cannot run at all never
gets that far: the installer runs its check first (section "Node installation").

Measured through the installer under the host's systemd, with one open server-sent event stream
and one open WebSocket and 32 clients of `POST` on a 12-core node at load average 18: 100 updates
in a row (median 335 ms, longest 637 ms each, each with a 200 ms observation window), 497 488
requests, none failed, none duplicated, the slowest 89 ms and the 99th percentile 16.6 ms; the
stream ended and the WebSocket got 1001 at the old process's deadline (3.1 s after the first
update, `--shutdown-timeout 3s`), and the WebSocket echoed through the old process during its
drain (`packages/sdk/release/test/traffic-switch-handover.test.ts`). The test bounds at 250 ms
what the switch adds to a request, and prints the slowest request beside the 100 ms the switch
aims at, the 99th percentile and the load average. What the switch adds is told apart from what
the node takes: a reference loop sends the same request straight to the target in the same
window, and a request through the switch is charged with its duration less the longest time one
direct request was held inside it (`packages/sdk/release/test/fixtures/switch-delay-reference.ts`).
A neighbour that stops the node stops both paths and charges the switch nothing; on a 12-core node
at load 48, with spinners beside the test and in another slice, 18 requests took 256–376 ms in
groups of four at the moments the direct path stalled 256–377 ms, and the switch was charged at
most 24 ms of any of them. The same file holds the control: the switch's main process stopped for
300 ms while the direct path flows is charged 290–306 ms, past the bound, quiet or loaded.

A connection kept alive and idle when the old process leaves is the one thing a handover can
lose, and only on direct access. The old process closes idle connections at the end of its
`--idle-grace`; a client that sends its next request on such a connection at that moment meets a
closed connection, which is the HTTP/1.1 keep-alive race any server that closes idle connections
has. Clients that keep their connections busy do not meet it, so the test above counts every lost
request as a fault. Measured with 32 active and 256 idle clients over 100 updates: 14 of 1 812 631 requests
failed directly against the switch, 0 of 1 712 112 behind nginx, which retries a request that met
a closed upstream connection before sending anything. A client that reaches the switch directly
retries such a request itself, as clients do for any keep-alive server.

### Restart: the recovery path

A restart (`systemctl restart`) is a stop followed by a start: the next process starts only once
the old one has exited. On `SIGTERM` the switch leaves without losing a request:

1. It closes its copy of the listener; the socket stays open in systemd. It goes on only when every
   connection it took before that is counted, so one taken at the last moment is answered too.
2. Every answer written from then on carries `Connection: close`, so a client on a kept-alive
   connection opens a new one, which waits for the next process.
3. Connections still open get `--idle-grace` (1 s) to send one more request; then idle ones are
   closed and active ones get the rest of `--shutdown-timeout` (30 s) to finish.
4. WebSockets cannot move to another process: each gets a close frame 1001 on both sides at once.
5. At the deadline what still runs is ended in order: 503 before an answer began, the end of the
   stream after it.

So a restart pauses the node: every new request waits in the socket's queue for as long as the old
process holds a request, up to `--shutdown-timeout`. One open stream makes that the whole timeout
(measured: 29.5 s for each new request with the default). A restart is for recovery and for a
changed unit, which applies only to a new process; an update of the binary alone is a handover.

The units a node runs are rendered by the installer (section "Node installation").
`TimeoutStopSec` exceeds `--shutdown-timeout`. systemd's default start limit (five starts in ten
seconds) would refuse a sixth restart in a burst, so the service unit sets
`StartLimitIntervalSec=0`.

## Routing

A service is a name, an optional deployment owner (`{projectId, deploymentId, environment}`), a
route and one active target (`host:port`). DevKit names every managed switch service by its full
deployment identity and route (`<project-id>-<deployment-id>-<environment>-<route-id>`,
`packages/sdk/release/src/traffic-switch/service-name.ts`), so two projects on the same node that
both declare `deploymentId: "primary"`, `environment: "production"` and the same `route.id` never
collide. A route is a set of hosts (empty: any host) and a path prefix (default `/`), matched
against whole path segments (`/api` matches `/api` and `/api/x`, not `/apix`). A service that names
the request's host beats one that takes any host; among equals the longest prefix wins. Two
services may not share a host and a prefix (`route-conflict`, naming the existing service's owner
when present), and a deploy whose `owner` differs from an existing service's `owner` (or an
unowned foreign service with disjoint target and hosts) is refused with `owner-conflict` (409). The
path is passed through unchanged.

Every deploy states the whole route: a deploy without `hosts` makes the service take any host.

## Proxy behaviour

- `X-Forwarded-For` is extended with this hop, never replaced; `X-Forwarded-Proto` and
  `X-Forwarded-Host` set by the front proxy are kept, and set from this hop only when absent. The
  `Host` header reaches the target as the client sent it.
- Hop-by-hop headers are dropped in both directions (RFC 9110 section 7.6.1), including those a
  `Connection` header names.
- Request bodies are streamed, not buffered; streamed answers (`text/event-stream`, chunked) are
  flushed as they arrive.
- Each target has its own connection pool; no proxy from the environment is used.
- An answer the switch makes itself carries `X-Switch-Reason` and a body that names nothing
  internal:

| Status | `X-Switch-Reason` | Meaning |
|---|---|---|
| 404 | `no-route` | no service matches the host and path |
| 502 | `upstream-unreachable` | the target refused or did not accept the connection |
| 502 | `upstream-failed` | the target broke off before answering |
| 504 | `upstream-timeout` | the target did not start its answer within `--response-header-timeout` |
| 503 + `Retry-After` | `drain-deadline` | the request was still running at its old target's drain deadline |
| 503 + `Retry-After` | `paused-queue-full` | the service is paused and `maxQueued` requests already wait |
| 503 + `Retry-After: 1` | `paused-wait-exceeded` | the request waited `waitTimeoutMs` and the pause did not end |
| 503 + `Retry-After: 1` | `switch-state-unreadable` | the switch started on a state file it could not trust (section "State") |

A client that leaves, or half-closes its connection after the request, which the server reads as
leaving, gets no answer: the connection is ended, never answered with an empty 200 the target did
not write, and it is not counted as a failure.

Each target is reached through at most `maxConnections` connections at once (default 256); a
request beyond them waits for a connection. A resume therefore releases its held requests to the
target no wider than that ceiling: ten thousand held requests reached a target 64 at a time, and
the switch held about 165 MB while they waited and peaked at 305 MB once they went on (it reached
579 MB with no ceiling), `packages/sdk/release/test/traffic-switch-resume-ceiling.test.ts`. A held
request costs some 16 KiB, the server's buffers and stack of its connection; the peak is the
garbage collector's headroom over that.

WebSocket upgrades are relayed frame by frame (RFC 6455 section 5.2), so the switch can place a
close frame between two frames. Other upgrades are relayed by the standard library's reverse proxy
and are cut, not closed, at a drain deadline.

## Front proxy

The switch listens on loopback only and is reached only from the host itself: the node's front
proxy and local application roles calling one another through `DEVKIT_TRAFFIC_SWITCH_ADDRESS`. The
declaration refuses any other address, and `apps doctor` reports `listens-beyond-loopback` when the
address the running switch serves is not loopback. The switch trusts the forwarding headers of
whoever reaches it (`X-Forwarded-Proto: https` from a local process is passed on as it came), which
is safe only because nothing else can.

The front proxy owes the switch two settings:

- **Its idle upstream connections close before the switch closes them.** The switch closes a
  kept-alive connection idle for `--idle-timeout` (75 s), and a leaving process closes its idle
  ones after `--idle-grace`. A client that sends into a connection at that moment gets a closed
  connection, and its request never reached a target. Measured directly against the switch,
  without a front proxy: 26 such errors in 1 972 084 requests across 100 restarts with 256 idle
  clients, all 1007 to 1027 ms after the restart began, at the end of the idle grace; through nginx, none in 1 670 994. So nginx's upstream
  `keepalive_timeout` is below `--idle-timeout` (nginx's default, 60 s, is), and
- **it resends an idempotent request that met a closed connection.** nginx does by default
  (`proxy_next_upstream error timeout`; it does not resend a `POST`, since the request may have
  reached the target): the error above means the request reached no target, so a resend is safe.

The nginx defaults named here are those of its documentation (`ngx_http_proxy_module`:
`proxy_next_upstream error timeout`, `non_idempotent` off since 1.9.13; `ngx_http_upstream_module`:
`keepalive_timeout 60s` since 1.15.3), read on 2026-12-08.

```nginx
upstream devkit_switch {
    server 127.0.0.1:8080;
    keepalive 64;
    keepalive_timeout 60s;
}
location / {
    proxy_pass http://devkit_switch;
    proxy_http_version 1.1;
    proxy_set_header Connection $connection_upgrade;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
}
```

### Role-to-role calls

When a node sets `traffic-switch`, DevKit injects `DEVKIT_TRAFFIC_SWITCH_ADDRESS`
(set to the policy's `listen` address, such as `127.0.0.1:8080` or `[::1]:8080`, exported as
`TRAFFIC_SWITCH_ADDRESS_ENV`) into every managed systemd service unit of the release — canonical,
standby and scheduled — via `Environment=` (`withResolvedNodeTrafficSwitchAddress` in
`packages/sdk/release/src/engine/node-traffic-switch.ts`). On a node that declares no switch the
variable is not set. A repository cannot hardcode `DEVKIT_TRAFFIC_SWITCH_ADDRESS` in a process's
`environment` declaration, because the address belongs to the node.

The address of a role itself is in `<ROLE>_URL`
([dev-stands.md](./dev-stands.md#the-addresses-of-an-application)).

When one role of an application calls another routed role of the same application over HTTP (for
example, a web frontend calling a `singleInstance` API during rendering), send plain HTTP/1.1 to
`http://<DEVKIT_TRAFFIC_SWITCH_ADDRESS><path>` with the target route's `Host` header rather than
connecting directly to the target role's loopback port. A direct call bypasses the switch and receives
`ECONNREFUSED` while a `singleInstance` role is paused and restarting (or hits a stopped instance
during a dual-slot cutover), whereas a call through the switch waits for the pause to resume and is
routed to the active instance.

Use an HTTP client that preserves an explicit `Host` header (for example `node:http` `request` or
`undici.request`; Fetch implementations that enforce the forbidden-header list ignore `Host`). Because
the caller speaks to the switch directly without nginx in between, handle a closed idle keep-alive
connection across a switch handover or restart the same way any direct client does (retry idempotent
requests before sending a body, or open a new connection).

## Control contract

HTTP with JSON bodies over the control socket. On a node systemd creates it (`root`, the node's
control group or `root`, mode 0660); without systemd the switch creates `--control` with
`--control-mode` (0660) and `--control-group`. Whoever may use it can route any service to any
address and make the switch ask any address for health, so it is root's and the control group's
alone. A request body is a JSON object with no unknown fields; a field left out takes the default.
Every answer names its schema. Debugging:
`curl --unix-socket /run/devkit-switch/control.sock http://switch/v1/status`.

The node layout keeps two paths of that socket apart. `runtimeControlSocket` is
`/run/<unit>/control.sock`, the one the rendered units name (`ListenStream=`, `--control`) whatever
root the layout was resolved against. `controlSocket` is where DevKit asks the switch: the same path
under the layout's `targetRoot`, so a release, `first-host` or an install resolved against another
root (`node.targetRoot`) reads the declaration and the socket of that root and never the switch the
machine itself runs.

| Operation | Body | Returns when |
|---|---|---|
| `GET /v1/status` | — (optional query: `includeOwner=1`) | at once: `traffic-switch-status/v1` (`owner` is omitted unless `includeOwner=1` is requested, preserving strict compatibility with older readers) |
| `GET /v1/requests` | — (query: `epoch`, `afterSeq`, `service`, `host`, `method`, `statusClass`, `pathPrefix`, `since`, `limit`) | at once: `traffic-switch-requests/v1` from the in-process ring buffer (4 096 entries) |
| `GET /v1/metrics` | — (query: `windowMinutes`, 1–60, default 15) | at once: `traffic-switch-metrics/v1` sliding 1-minute buckets, status counts, RPS, error rate and latency quantiles (`p50`/`p75`/`p95`) |
| `PUT /v1/state` | `services [{name, target, hosts, pathPrefix, health, maxConnections, owner}]`, `drainTimeoutMs` | the targets it stopped routing finished or were ended |
| `POST /v1/handover` | `{}` | the successor serves and systemd knows it as the main process |
| `POST /v1/services/{name}/deploy` | `target`, `hosts`, `pathPrefix`, `health {path, timeoutMs, intervalMs, requestTimeoutMs}`, `drainTimeoutMs`, `maxConnections`, `owner` | the previous target finished what it held, or its drain deadline passed |
| `POST /v1/services/{name}/rename` | `to`, optional `owner` | at once: renames the service in place under the router lock without interrupting in-flight HTTP traffic or WebSockets |
| `POST /v1/services/{name}/pause` | `drainTimeoutMs`, `waitTimeoutMs`, `maxQueued`, `maxPauseMs` | the requests admitted before the pause finished or were ended |
| `POST /v1/services/{name}/resume` | optional `health` | the target answered healthy (when asked) and the held requests went on |
| `POST /v1/services/{name}/remove` | `drainTimeoutMs` | the target finished what it held or its drain deadline passed |

Defaults: health path `/`, budget 30 s, interval 250 ms, attempt 2 s; drain 30 s; pause wait 30 s,
queue 1024, pause ceiling 2 min; 256 connections to a target.

Every change is written before it is in force: a deploy, a remove or a replace whose state cannot
be written is refused (`state-not-persisted`, 500) and traffic stays where it was, so a restart can
never route to a target DevKit stopped after a deploy it was told succeeded. A pause or a resume,
which ends by itself or is ended by a restart either way, is written after it is in force; a
failure to write it is logged (`state-write-failed`).

**deploy.** The candidate is asked `GET <health.path>` until it answers 2xx or the budget is
spent. No success: `candidate-unhealthy` (422) and traffic stays where it was. First success: new
requests go to the candidate at once; the previous target takes no new request and keeps the ones
it holds until they finish or `drainTimeoutMs` passes. At the deadline a running HTTP request is
answered 503 `drain-deadline` (or cut if its answer had begun) and a WebSocket gets close frame
1001 on both sides. The result says how many finished (`completed`) and how many were ended
(`forced`). A deploy to the address already active updates the route and switches nothing. One
deploy per service at a time (`deploy-in-progress`, 409).

**pause / resume.** For a role that cannot run twice: pause holds the service's new requests,
waits up to `drainTimeoutMs` for the requests already admitted, ends the rest, and drops the
pooled connections to the target. The role is restarted on the same address; resume (with a
health check, so held requests do not meet a process that is not listening yet) releases the held
requests. A held request waits at most `waitTimeoutMs`; at most `maxQueued` wait at once; past
either ceiling it is answered 503 with `Retry-After` at once, never left hanging. A pause ends by
itself after `maxPauseMs`, so a caller that died does not hold a service forever.

**remove** stops routing the service and drains its target like a deploy drains the previous one.
It also cancels a deploy of the service that has not switched yet.

**replace** (`PUT /v1/state`) makes the routing exactly the services listed, in one write: listed
services are routed as listed without a health check (the caller asserts its targets serve), every
other service is removed and drained, every pause ends and held requests go on. It is how DevKit
gives the switch its whole desired state, and the one change a switch on an unreadable state takes.

**handover** is what `systemctl reload` runs (section "Process model").

**Refusals** are `traffic-switch-error/v1`: `{schema, code, message, action}` with codes
`invalid-request` (400), `service-not-found` (404), `unknown-operation` (404), `deploy-in-progress`
(409), `deploy-cancelled` (409), `route-conflict` (409), `owner-conflict` (409),
`service-not-paused` (409), `switch-state-unreadable` (409), `switch-handing-over` (409),
`handover-busy` (409), `candidate-unhealthy` (422), `state-not-persisted` (500),
`handover-failed` (500), `internal` (500).

**Status** names the process (`version`, `pid`, `startedAt`, the address it serves as `listen`,
and `stateUnreadable` with the file, where it was moved and why, while it serves no routes) and
lists every service: route, `maxConnections`, `running` or `paused` with `pausedAt` and the number
`queued`, the active target and the targets still draining (each with requests and WebSockets in
flight), counters since the process started (`requests`; `failures`, answers the switch made
itself; `rejected`, requests a pause refused; `targetErrors`, 5xx from targets) and `lastSwitchAt`.

## State

The routing survives a restart and a handover in `--state`: `{"schema": "traffic-switch-state/v1",
"services": [...]}` with each service's route, target, health check, connection ceiling, last
switch and a pause in force. Optional service ownership metadata is persisted atomically in a
companion file beside it (`state.json.owners`, schema `traffic-switch-owners/v1`, removed when no
service carries an owner), so `state.json` stays strictly `traffic-switch-state/v1` and remains
readable if a node rolls back to an earlier switch binary. Every change rewrites the file whole: a temporary file in the same
directory, `fsync`, `rename`, `fsync` of the directory. A process killed between the two leaves
its temporary file (`.state-*.json`), which nothing reads; the next process to start on the
directory removes it before it writes (`state-write-abandoned`). Every write of the state and of
the record of an untrustworthy state takes one lock in the process, and a handover's flush takes it
too, so a successor starts after the write its predecessor was making when the handover began,
never beside it (`TestAHandoverWaitsForAReplaceStillWritingInAnUnreadableState`). Restored targets are not health-checked
again: they were proved when deployed, and the switch restarting does not restart them. A restored
pause keeps its original start, so its ceiling is not extended by the restart.

The file is a cache: DevKit knows where every service is routed, because its releases put them
there. So a file the switch cannot trust (it cannot be read or parsed, holds data after its
document, or names a format this binary does not read: another file's, or a newer schema) does not
stop the switch and does not close the node's port. The switch moves the file aside, beside itself,
as `state.json.unreadable-<UTC time>`, starts without routes, and answers every request 503
`switch-state-unreadable` with `Retry-After: 1`; the status snapshot and `apps doctor` name the
file, where it went and why. Every change but a replace is refused (`switch-state-unreadable`), and
the replace that gives the switch its whole state ends the condition and is written as a new file.
The condition is state, not the memory of a process: before the file is moved aside the switch
writes `state.json.unreadable` (the problem: file, where it went, why, when), and every process
that starts on the directory, after a restart or by a handover, answers 503 and names the problem
until the replace removes the record. A successor started by a handover is stricter about a state
file it cannot read: it refuses, so its predecessor keeps serving. Proved for a truncated file, a file of another format and a newer schema
under the host's systemd: every request answered 503 with the reason, none reset, the problem and
the `apps doctor` finding unchanged across a `systemctl restart` and a `systemctl reload`, traffic
back after one replace (`packages/sdk/release/test/traffic-switch-unreadable-state.test.ts`).

A binary reads the schema it writes and the one adjacent to it, so a binary rolled back by one
release reads the state the newer one wrote. The reader is strict, so a field added under the same
schema would be refused by the previous binary as unknown: a new field is a new schema. A new
schema therefore takes two releases: the first reads it beside the old one and still writes the
old one; the next writes it. `v1` is the only schema so far (`ReadableSchemas` in
`traffic-switch/internal/state/state.go`). `internal/state/compatibility_test.go` holds the rule:
every schema the binary reads has a frozen file in `internal/state/testdata` that the binary
reads, and the fields the binary writes are the frozen field list of the schema it writes. Once a
release holds a frozen file, the tree holds it byte for byte, so a schema cannot change under its
old name by editing its field list with it
(`test/a-frozen-switch-schema-is-never-edited-after-its-release.test.ts`).

## Observability

One JSON line per event on stdout (the journal): `start`, `route`, `switch`, `drain`,
`health-failed`, `pause`, `resume`, `pause-expired`, `remove`, `replace`, `handover`,
`handover-failed`, `notify-failed`, `notify-unconfirmed`, `shutdown`, `refused`,
`state-unreadable`, `state-problem-stale`, `state-problem-unrecorded`, `state-write-abandoned`,
`state-write-failed`. With
`--log-requests`, one `request` line per request.

### In-process L7 request ring and sliding metrics

Independently of `--log-requests` (so journald does not grow under load), the switch records every
proxied HTTP request, WebSocket `101` upgrade (captured immediately upon switching protocols so
long-lived connections are visible before close) and client abort (`499` when the upstream proxy
aborts via `http.ErrAbortHandler`) inside an in-memory observer (`traffic-switch/internal/observe/`):

- **Bounded request ring (`GET /v1/requests`, `traffic-switch-requests/v1`):** fixed-capacity 4 096
  entry ring keyed by a cryptographic per-process `epoch` and strictly increasing `seq`. Callers
  poll incrementally with `epoch` + `afterSeq` and receive `gap: true` after a restart, handover or
  ring wrap. Paths strip query strings, fragments and control characters (capped at 256 bytes);
  `X-Request-Id` is retained only when it matches `^[A-Za-z0-9._:-]{1,128}$`; no headers, cookies,
  query secrets or bodies are retained.
- **Sliding L7 metrics (`GET /v1/metrics`, `traffic-switch-metrics/v1`):** 60 one-minute buckets
  tracking status counts (`2xx`/`3xx`/`4xx`/`5xx`/`other`), RPS, 5xx error rate and reservoir-sampled
  latency quantiles (`p50`, `p75`, `p95`; `null` when a window has no samples; multi-minute windows
  pool per-minute reservoirs) both node-wide and per service (capped at 256 services per one-minute
  bucket). Measured overhead of `observe.Recorder.Record`: 544.5 ns/op, 64 B/op (4 allocs/op) on
  `BenchmarkRecord` (`go test -bench=BenchmarkRecord ./internal/observe`).

## Measured

On a 12-core Linux node under a load average between 18 and 28, loopback, 32 clients with
keep-alive, targets served by `Bun.serve`, the switch under the host's systemd with socket
activation; the same steps through a front proxy (nginx 1.31, `proxy_pass` with keepalive and
upgrade headers) gave the same results.

| Step | Failed requests |
|---|---|
| switch to a new target with a 4 s request in flight (it finished on the old target) | 0 |
| pause, restart the role on the same port for 2.5 s, resume | 0 (longest wait 2.5 s) |
| the same restart without a pause | all requests of the gap, 502 `upstream-unreachable` |
| candidate that never answers healthy | 0, refused after its 3 s budget |
| restart of the switch itself (`systemctl restart`) with short requests only | 0 |
| 100 updates (handover) with a stream and a WebSocket open | 0, slowest request 80 ms |
| WebSocket across a switch with a 3 s drain | kept working on the old target, then close 1001 at 3.0 s |

Binary 8.1 MB for `linux/amd64` and 7.5 MB for `linux/arm64` (stripped, 8 106 144 and 7 536 800
bytes), resident memory 16 to 18 MB under that load. Interleaved runs of
3 s each against a target answering directly: about half the direct throughput and 0.5 ms added at
the median, on par with a ready-made proxy measured beside it.

The properties are held through the installer in the native lane (root, systemd):
`traffic-switch-node-install.test.ts` installs from the release asset, restarts three times and
updates once under 32 clients of `POST`, none failed, then removes;
`traffic-switch-handover.test.ts` and `traffic-switch-unreadable-state.test.ts` hold the handover
and the unreadable state as measured above, and `traffic-switch-update-rollback.test.ts` the
self-check, the observation window and the rollback. The load is `POST` on purpose: a client may resend a `GET`
that met a closed kept-alive connection by itself, which hides the failure the test is for.

## Toolchain

One Go version and the sha256 of each official archive are declared in `scripts/go-toolchain.ts`
(`GO_TOOLCHAIN`), and every Go command of the repository takes its compiler from
`ensureGoToolchain`: the node gate, the test fixture, the clean runner and the release assets. The
archive is downloaded from go.dev, hashed while it arrives, refused unless the digest is the
declared one (`go-toolchain-digest-mismatch`), unpacked into a private directory and published by
one rename under a hold, into a cache entry named after the digest. The download and the unpacking
happen in one scratch per entry (`<entry>.partial`) that only the holder writes, so a holder killed
mid-download leaves at most one partial archive, and the next holder removes it first. The cache lives in the gate
run's scratch inside a gate (`DEVKIT_GATE_SCRATCH`), in `DEVKIT_GO_TOOLCHAIN_CACHE` when an
operator keeps one, and otherwise in the account's persistent cache: `/var/cache/stitchdevkit` for
root, `$XDG_CACHE_HOME/stitchdevkit` (else `~/.cache/stitchdevkit`) for any other account. Never the
system temporary directory: `systemd-tmpfiles` ages out files nobody read for days there
(`e /tmp - - - 3d` on a typical node, `10d` upstream), a toolchain loses the files a build does not
open (`bin/gofmt`, most of `src`), and the entry stays under a marker that still names it.

Root's cache is the machine's copy, `/var/cache/stitchdevkit/go-toolchain` with mode 755: every
account reads it and only root writes it. Any other account's cache is private, mode 700, and its
name carries the uid (`go-toolchain-<uid>`), so a cache another account created is never written.
An account without root first runs the compiler root published in the machine copy and unpacks one
of its own only while root has published none, so a node holds one compiler, not one per account.
The node gate asks for the machine copy as root before it hands its stages to the gate account
(`prepareMachineGoToolchain` in `scripts/gates.ts`); a refusal there is said and the run goes on,
since a stage that needs the compiler asks again and is refused in the same words. The native lane
runs as root and takes the machine copy, so it downloads the archive once per declared version, not
once per run; an entry of a version no longer declared stays until it is removed by hand, because
another checkout on the node may still declare it. No network and no cache is
`go-toolchain-unavailable`, with the action. Nothing installs Go on a node or in a workflow.

A cache entry is trusted by its owner and mode, not by its bytes. The marker beside it says which
archive was unpacked there; at every use the path down to `bin/go` and `bin/gofmt` must be the
caller's (root's, in the machine copy) and writable by it alone, and the marker must name the
declared archive. A machine copy that fails this is refused by name, not passed over. An entry whose marker names the declared archive
and that lost one of those files is unpacked again under the hold (`incomplete`), not refused: only
the caller writes its private cache, so a missing file is something removed, not something planted;
an entry without a marker, a file of another account, a link or a mode others may write is refused
as before. The unpacked
bytes are not hashed again and the files under `pkg/tool` are not walked: in a private cache another
account is kept out by the cache root, held to its owner and mode 700; in the machine copy, mode 755,
the files below `bin` keep the modes of the official archive, where nothing is writable by group or
others, and only root could change that. The owner can rewrite its own cache whatever is checked.
A machine copy an account cannot read (a directory above it made private) is refused as
`go-toolchain-cache-unreadable`, not passed over: a private copy beside it is the duplicate the
machine copy exists to avoid.

`scripts/traffic-switch.ts check` is the Go stage (`bun run traffic-switch:check`): `gofmt -l`
(any output is red), `go vet ./...`, `go test -race ./...` with `CGO_ENABLED=1` and the runner's
C compiler. `build` makes the static binaries:
`CGO_ENABLED=0 -trimpath -buildvcs=false -ldflags '-s -w -X main.version=<version>'`, for
`linux/amd64` and `linux/arm64`. The build cache and module path live in the run's directory, by
default `go-work` in the caller's own cache, mode 700: Go links cached objects into a binary
unchecked, so a build cache is never shared between accounts, and root signs the release binaries
from its own. After every use the cache is brought back under 1 GiB by removing the entries used
longest ago (`scripts/go-build-cache.ts`): Go itself removes only what nothing used for five days. An
entry used in the last 90 minutes stays, because another build may be about to open it.

## Gates and clean runner

The gate runs `traffic-switch:check` in its first wave beside `check` and `lint`. A selective run
owes it only when a file under `traffic-switch/`, or one of its two scripts, changed since the
release; otherwise it says it owes nothing. A changed file under `traffic-switch/` selects the
tests that reach `scripts/traffic-switch.ts` (`sourceTrees` in `scripts/gate-selection-rules.ts`)
rather than making the run whole: the client test and the node install tests. The native install
test is in `NATIVE_LANE_FILES`.

The clean runner (`.github/workflows/ci.yml`) runs the same check and cross-builds both
architectures through the same script.

## Release assets

`publication-guard.ts --assemble` builds `devkit-switch-<version>-linux-amd64` and
`-linux-arm64` into the release directory. Their sha256 enters `manifest.json` (kind
`node-binary`, platform `linux-x64` or `linux-arm64`) and `SHA256SUMS`, under the same signature
as the archive. `--verify`, and through it `publication:guard-release` and the `verify` stage,
refuses a release whose manifest lacks either binary (`publication-guard-missing-traffic-switch`).
The npm archive carries neither the Go source nor a binary. `traffic-switch` is a shipping path,
so `release:readiness` asks for a new version when its source changes.

Two builds of one tree, in different directories, by root and by an unprivileged account, with
separate build caches, gave identical bytes for both architectures.

## Node installation

A node declares that it runs the switch in the setting `traffic-switch` ([node-settings.md](./node-settings.md)):

```bash
sudo devkit settings traffic-switch --why "the node runs the switch" \
  --value '{ "listen": "127.0.0.1:8080", "controlGroup": "<group>" }'
```

`listen` is one loopback address. `controlGroup` is optional; without it only root uses the
control socket. `shutdownTimeoutMs` sets `--shutdown-timeout`, and `targetNetworks` lists networks
besides loopback the switch may reach (`IPAddressAllow=`). Each is an address, or a network written
without leading zeros, that lies inside a private or link-local range and is no wider than it:
`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` (RFC 1918), `100.64.0.0/10` (RFC 6598),
`169.254.0.0/16` (link-local), `fc00::/7` (unique local) and `fe80::/10` (link-local). A public
address, however narrow, the whole network (`0.0.0.0/0`, `::/0`), a mapped IPv4 address
(`::ffff:0:0/96`) and a zone (`fe80::1%eth0`, which `IPAddressAllow=` refuses: measured) are refused.
Without the setting no switch unit exists on the node, so a
node that updates listens on nothing new; taking it back (`--reset`) removes the units and the binary on
the next install (the state directory stays with systemd).

`devkit update` from signed GitHub Releases downloads the switch for the machine's architecture
beside the archive, checks it against the signed `SHA256SUMS` and hands it to the candidate's
`apps-install` (`--traffic-switch-asset`, `--traffic-switch-sha256`). After the node's own install
the installer brings the switch to the declaration (`applyTrafficSwitchNode`). On a node running a
working-tree dev build (where `devkit update` is held), `bun run dev:deliver --local` or `--ssh`
builds `devkit-switch-<version>-linux-<arch>` from `traffic-switch/` for the target node's
architecture, passes it through the same `apps-install` flags, and verifies the reconciled switch;
`bun run dev:restore` returns it to the signed release (or removes it when the declaration was
deleted). See [`dev-delivery.md`](./dev-delivery.md#end-to-end-production-release-from-a-working-tree).
A `traffic-switch-not-installed` refusal names the way the node takes DevKit, read from the node
itself in one place (`nodeTrafficSwitchInstallAction`): the release on the node, `first-host` and
`explain --node` (through `devBuild` of `deployment-traffic-read/v2`) say `devkit update` on a
signed release and `dev:deliver` on a dev build. When the node's `dev-build.json` cannot be read,
`devBuild` is `null` and the refusal names both ways and `devkit status`, rather than guessing
the signed one.

When a Linux node already runs the latest signed DevKit release, `devkit update` still compares
the setting `traffic-switch` against the installed binary digest, the rendered systemd
units and the socket activation state (`assessTrafficSwitchDrift`, `reconcileCurrentTrafficSwitch`).
If the switch differs (missing, different binary digest, missing or changed units, inactive sockets,
or installed without a declaration), `devkit update --check` reports `available` without writing
anything, and `devkit update` downloads only `devkit-switch-<version>-linux-<arch>` when the binary
is absent or differs, verifies it against signed `SHA256SUMS`, and runs `applyTrafficSwitchNode`
without reinstalling the DevKit archive. A refusal from `applyTrafficSwitchNode` fails that update
as `node-update-traffic-switch-failed: <code>` while leaving the installed DevKit generation
untouched. When neither a declaration nor any switch file exists, `devkit update` returns `current`
without downloading the switch binary or calling `systemctl`.

1. The units on the node are read first: a unit file that cannot be read (a directory, a mode its
   reader may not open) is refused as `traffic-switch-unit-unreadable` before the asset is read or
   anything is written, since a rollback would otherwise remove a unit it never read. Then the
   asset is checked again: its sha256 is the signed one (`traffic-switch-asset-digest-mismatch`)
   and it is a 64-bit ELF for this machine (`traffic-switch-asset-foreign-architecture`). Nothing
   is written before both hold.
2. The new binary judges itself before it is given the port. It is written beside the installed
   one (`devkit-switch.next`) and run as `devkit-switch check --state <the node's state file>`: it
   reads the state the running switch keeps, restores it into a router that serves nothing, and
   prints `traffic-switch-check/v1` (its version, whether the state is `readable`, `absent` or
   `recorded-unreadable`, how many services). A binary that does not run, cannot read the state or
   names another version is refused as `traffic-switch-self-check-failed`, nothing else was
   touched, whether the update would have been a reload or a restart. The staged file is removed
   either way: the checked bytes go in place only when the update is about to start them.
3. The previous binary and units are kept in memory; the units are rendered from the package's
   templates (`packages/sdk/release/src/traffic-switch/node-layout.ts`) into `/etc/systemd/system`:
   `devkit-switch.socket`, `devkit-switch-control.socket` and `devkit-switch.service`. The binary
   is written over `/usr/local/lib/stitchdevkit/traffic-switch/devkit-switch` by one rename, just
   before the start, restart or reload that runs it. From the unit files on, a failure is rolled
   back: a `daemon-reload` or an `enable` that fails, and a failure that is not one of the
   installer's refusals (a file system that stops writing, a `systemctl` that cannot be run), which
   is then rethrown as it was. Only what the update changed is taken back: the files it wrote, a
   `daemon-reload` when it wrote a unit, and a restart only when it restarted or reloaded the
   service. A failure before it wrote anything, or one while it prepared a handover (the journal
   mark, the write of the binary, which is whole or not at all), changed nothing: the update is
   refused as `traffic-switch-unchanged` with the cause, and the running switch is not touched.
4. First install: the units are enabled and started. A new binary alone: a reload, which hands the
   sockets over. `systemctl reload` says only that the job failed, so the installer reads the
   reason from the unit's journal through the package's one reader of a unit journal
   (`readSystemdJournalLog`): a cursor at the journal's end before each attempt, and only the lines
   after it. That reader prints every field whole (`--all`) and always moves on: an entry longer
   than the page's byte ceiling is cut there and says how many of its bytes it shows
   (`[devkit: <n> of <m> bytes shown]`), a page that would outgrow the 1 MiB one `journalctl` run
   may write is asked again with half as many entries, and one entry larger than that is read as
   `journalctl` shortens it and said as not shown (measured on journald with 64 KiB, 30 × 40 kB
   and 1.2 MB entries, `a-journal-line-longer-than-the-page-is-cut-native.test.ts`).
   `devkit-switch handover`, the unit's `ExecReload=`, writes a refusal as one
   `traffic-switch-error/v1` line, and the installer takes its `code` from the contract, never
   from its words. A switch busy with a deploy or a pause (`handover-busy`) is asked again every
   second for up to `TRAFFIC_SWITCH_BUSY_WAIT_MS` (150 s, above a pause's default ceiling of two
   minutes); still busy, the update is refused as `traffic-switch-busy`. Any other refusal is
   `traffic-switch-handover-failed` with the switch's refusal. The new binary is on disk only
   during an attempt: a refused one puts the previous binary back at once, before the journal is
   read and before the wait, so a running switch that falls while the update waits is started
   again by systemd from the binary it ran (proved by killing it in the wait,
   `traffic-switch-handover-pause-native.test.ts`). Changed units: the service is restarted (the recovery path,
   with its pause), and a changed socket unit is restarted too.
5. The installer waits until the switch answers `status` with the new version, then watches it for
   `TRAFFIC_SWITCH_OBSERVATION_MS` (5 s): every 200 ms the service must be active with the same
   main process and restart count and answer `status` with the new version.
6. A switch that does not start on new units or never answers as the new version
   (`traffic-switch-restart-failed`), or that answered and falls inside the window on either path
   (`traffic-switch-unstable`), is rolled back; the class is what the update reached, not a word of
   the reason: the previous binary and the
   changed units go back, systemd reloads, the changed sockets and the service restart, and the
   installer waits for the previous version to answer. When that fails too the refusal is
   `traffic-switch-rollback-failed`, naming both causes, and the node may serve nothing.
   An update that fails before the switch was restarted or reloaded (a `daemon-reload` or `enable`
   that systemd refuses, a file that cannot be written) restarts nothing: what it wrote is put back,
   systemd reloads, and it is refused as `traffic-switch-unchanged`, the running switch serving on.
   When putting those files back fails, the refusal is `traffic-switch-rollback-incomplete`: the
   running switch still serves, and systemd is asked to reload once it answers.
   A switch that held has its restart count reset (`systemctl reset-failed`). systemd counts
   automatic restarts in `NRestarts`; booting, `systemctl start`, `systemctl restart` and
   `systemctl reset-failed` set it back to zero, the last one without stopping an active service,
   and a reload does not (all measured on systemd 259). After the reset every base the count can
   have is one systemd resets itself, so no record of an earlier count can outlive it, and the
   count is read as it is. A count that cannot be reset is said in the outcome line and left as it
   is, holding the previous binary's falls too: more falling, never less. A switch that falls
   after the window is restarted by systemd (`Restart=on-failure`) on the new binary, the
   installer, already done, does not roll it back, and `apps doctor` names it `crash-looping` once
   systemd restarted it `TRAFFIC_SWITCH_CRASH_LOOP_RESTARTS` (3) times since its count was last set
   back. There is no window of time: a loop slower than any window is still a loop, and a finding
   that comes and goes with the moment it is read is one nobody can act on. It stays until the
   count is set back by the next update that holds, an explicit start or restart, a boot or
   `systemctl reset-failed <unit>`, which is also how an operator clears it; a bare
   `systemctl reset-failed` of the whole node clears it too, and with it the record of those falls.
   The probe asks only `ActiveState`, `MainPID` and `NRestarts`, which every systemd the units run on
   (247 and later) prints alike: no `--timestamp=` choice, whose `unix` form came only in 251.
   Measured: a switch that
   dies 6 s after it starts is `updated` with two earlier falls of the previous binary not counted,
   then named at its third restart; after an explicit `systemctl restart` it is named again at the
   third restart since, the count going up one fall at a time
   (`traffic-switch-update-rollback.test.ts`).

Measured under the host's systemd with 16 clients of `POST`: `/bin/false` as the asset is refused
by its check in 56 to 82 ms on both paths with the binary, the units and the main process
unchanged; a binary that dies at start on new units is rolled back in 1.5 s; one that dies a
second after it is ready is rolled back in 2.7 s on new units and 1.5 s on a reload. The requests
in flight in the process that died fail (at most one per client per crash; 32 failed beside 24 285
answered across the three crashes), which a rollback cannot undo; every other request was answered.

The service runs as a systemd dynamic user in its own user namespace, with no capabilities, a
read-only system, no home, no devices, no other process visible, private `/tmp`,
`AF_UNIX`/`AF_INET`/`AF_INET6` only, loopback and the declared networks only, and a system call
filter; `StateDirectory=` holds its state. `ExecReload=` runs with root's rights (`+`), because the
control socket is root's and the control group's. `systemd-analyze security` rates the unit
**0.9 (SAFE)**; what it still counts cannot be closed for a proxy:

| Item | Exposure | Why it stays |
|---|---|---|
| `PrivateNetwork=` | 0.5 | the switch connects to targets on the host's addresses |
| `RestrictAddressFamilies=~AF_INET/AF_INET6` | 0.3 | proxying is its job |
| `RestrictAddressFamilies=~AF_UNIX` | 0.1 | the control socket and the notification socket |
| `IPAddressDeny=` | 0.1 | the allow list is loopback and the declared networks, which is the intent |
| `DeviceAllow=` | 0.1 | `ProtectClock=` leaves `/dev/rtc` readable |
| `RootDirectory=` | 0.1 | the system is already read-only; an empty root would need the state and sockets bound in |

The outcome is a `traffic-switch:` line on the installer's stderr; a refusal leaves the DevKit
install standing and `apps doctor` names it. An update from another source carries no switch
asset: an installed switch is kept, and a declared one that is not installed is refused as
`traffic-switch-asset-missing`.

`apps doctor` reports the switch as `trafficSwitch` (`traffic-switch-node/v1`): declared,
installed, the binary's version beside DevKit's, whether systemd holds both sockets, the service's
state (`serviceState`, systemd's `ActiveState`), the switch's whole `status` when it answers, and
`restarts`, systemd's count since the update, a start or a boot (null when nothing is installed or
systemd cannot be asked). Each finding (`not-installed`, `socket-inactive`, `not-answering`,
`version-differs`, `installed-without-declaration`, `declaration-unreadable`,
`listens-beyond-loopback`, `state-unreadable`, `crash-looping`, `systemd-unreadable`,
`services-unreadable`, `nginx-unreadable`) degrades the doctor. Unknown is a finding: systemd that
cannot be asked about the sockets or the service is `systemd-unreadable`, never a healthy switch.

The node read service serves the same report as `node-traffic-switch-read`, advertised among the
node's capabilities; one function reads it for both (`node/read/traffic-switch-read.ts`). Its
`routes` lists each route the node installed to the switch with the deployment's port, the standby
port its reservation holds, where the switch sends it now (`slot`: `canonical`, `standby`,
`foreign`, `absent`) and the targets still draining. Routes that were not asked are `not-asked`;
routes that cannot be read are `unavailable` with `reason` (`switch-not-answering`,
`routes-unreadable`) and `detail`, never an empty list.

The report also holds the switch against the routes of the node (`services`): every fragment the
node installed to the switch's address owes the switch a service named after its deployment and
route, routed to the port its catalog route names (`traffic-switch/node-services.ts`). A service
the switch does not hold is `switch-service-missing`, one routed elsewhere `switch-target-foreign`,
one paused `switch-service-paused` and one whose previous target still holds requests
`switch-target-draining`; each degrades the doctor, and a route registry or catalog that cannot be
read is `services-unreadable`. A route whose domain grant names an nginx `upstream` block
(`upstreamAlias`) is held against the configuration nginx serves: a block that does not list the
switch's address is `switch-upstream-alias-elsewhere`, and a configuration that cannot be read is
`nginx-unreadable`. The routing inventory reads a route the node installed to its switch
as served through it, not as an upstream that differs from its process's port
(`node/route/switched-route-evidence.ts`).

## Release

A release moves a role's traffic through the switch in two moves, candidate on a standby port
then final on the deployment's own port. What of that path is in the package so far:

- **The standby port.** A role behind the switch holds a second port beside its own, filed as an
  ordinary `deployment-reservations/v1` entry of the same deployment under the role's standby key:
  `PORT` stands beside as `devkit-standby:PORT`, `api:PORT` as `devkit-standby-api:PORT`
  (`packages/sdk/release/src/deployment/standby-reservation.ts`, `decideStandbyPort`). The registry
  is read by every DevKit version on the node at once and v1 is strict as released, so the standby
  port is not a new field: an older reader parses the entry and counts the port as taken, which
  `a-standby-port-reads-as-taken-to-devkit-0-309.test.ts` proves with the reader of `v0.309.1`
  taken from its tag (the control, a `standbyPort` field, fails that reader whole). The role a
  standby entry stands beside is derived from its key, with no second file. `devkit-standby` is a
  name DevKit keeps for itself (`isReservedInfrastructureName`, the one list of such names): a target
  or a port declared under it is refused (`target-id-reserved`, `port-name-reserved`), and the
  writer refuses by name a deployment that declares its role's standby key
  (`standby-key-declared`). The standby port is issued from the same range, never handed to another
  deployment, and has the role's profile and expiry, so it is released, quarantined and expired with
  it; a release no longer made through the switch releases it as an undeclared name. Rolling the
  node's DevKit back below 0.310.0 does the same: that version releases the standby entry as a name
  the deployment stopped declaring, so the port is quarantined for a day and then free, and the next
  release through the switch reserves one again. Every reader of the registry that asks which ports
  are taken (the reservation and lease allocators, the occupant declaration, a correction, the
  import of a port a deployment already serves on, the node port map) reads them through one reader
  (`nodeTakenPorts`, `packages/sdk/release/src/deployment/taken-ports.ts`). It names a standby port
  as its own kind of holder, because it is taken for its own deployment too: a role of the same
  deployment imported onto it is refused (`port-is-a-standby-port`), and only the standby entry
  itself stands there (`deploymentPortInTheWay`). The port map names it beside its
  deployment's port (`standbyPort` of `node-port-map/v2`); a node read that does not ask for `v2`
  (`portMapSchema`) is answered `v1`, where it is the row the registry holds, until
  `NODE_PORT_MAP_V1_REMOVAL_DATE` (`packages/sdk/release/src/node/port-map-v1.ts`).
- **The standby unit.** The candidate of a role runs in a second unit, `<unit>-standby.service`
  (`supervisor/systemd-standby-names.ts`). The suffix is DevKit's: a role whose name or unit ends
  with it (`api-standby.service`, `api.standby`) is refused by name when the supervisor is built
  (`systemd-role-name-reserved`, `isReservedStandbyName`), because it is the unit or the binding
  the standby of another role takes. The unit is
  rendered by the same function as the canonical unit
  (`packages/sdk/release/src/supervisor/systemd-standby-units.ts`): the same `ExecStart`, sandbox and
  journal, the standby port in place of the deployment's, its own binding file
  (`<process>.standby.environment`, because the canonical unit keeps reading the previous release's
  binding while the candidate runs) and no `[Install]`, because it lives only through a release.
  It is written beside the canonical unit when the release is prepared, and installed from those
  bytes, its digest checked against the rendering.
- **The handoff** (`packages/sdk/release/src/adapters/systemd-switch-handoff.ts`, wired
  automatically inside `createSystemdSupervisor`). Each route of the release's manifest that runs a
  process is a switch service named after the deployment and the route, with the route's domains and
  path prefix, the role's readiness path as its health check and its stop timeout as its drain.
  Dual-slot roles stop any lingering active or activating standby unit left behind by an earlier
  aborted release, start fresh standby units on standby ports, move traffic to standby once ready,
  stop the previous units, start the canonical units, move traffic back and retire the standby units
  (a standby retirement failure after final is already serving warns via `cleanupFailure` and never
  stops or rolls back the serving final generation; handoff leaves `interruptionMs: null` because
  route continuity is measured externally). Single-instance roles (`singleInstance: true` or
  `singleInstance: { maxPauseMs }`) hold incoming requests under a bounded switch pause while the
  canonical unit restarts in place, verify HTTP readiness through `resume`, and roll back to the
  previous unit while lifting the pause on any failure (`adapters/systemd-switch-pause.ts`). A pause
  holds only the role's own stop, start and readiness: every unit and binding of the release is
  written and one `daemon-reload` makes them visible while the previous units still serve, before
  the pause begins. In a mixed handoff combining overlap and single-instance roles
  (`adapters/systemd-switch-overlap.ts`, `adapters/systemd-switch-pause-window.ts`), overlap roles
  move to standby, the previous overlap units stop, then each single-instance role is paused,
  stopped, started, read back as the exact target and resumed through its health check, and only
  then do the canonical overlap units start; a previous overlap unit a single-instance role depends
  on stops after that role restarted (a dependent stops before what its final drain needs), never
  inside the pause. Paused roles resume before overlap roles move back to canonical ports and before
  overlap traffic is restored on rollback, so an overlap role's readiness probe or draining
  in-flight requests calling a single-instance role through the switch never wait on a held pause;
  any failure after the resume re-pauses the single-instance roles (best effort) before rollback
  stops their target units, and a `finally` guard force-resumes any still-paused service when
  recovery exits before `restoreTraffic`. A
  declared `maxPauseMs` exceeding the switch ceiling (`120_000` ms) is refused before any unit stops
  (`traffic-switch-pause-exceeds-ceiling`). `previous` and `final` share the canonical port and are
  told apart by the release the process behind it reports. Traffic is restored to what each service
  had before the first move, and a service the release created is removed. Before anything starts it
  refuses a node that declares no switch or whose switch does not answer
  (`traffic-switch-not-installed`, with the action: declare it and run `devkit update`), a routed
  role without HTTP readiness (`traffic-switch-readiness-missing`), a changed role no route serves
  (`traffic-switch-role-without-route`) and a role whose port the node issued under another number
  than the one its route is sealed on (`traffic-switch-route-port-differs`): the switch would move
  the route where the front proxy, the route registry and the doctor do not look. Each switch of the
  release's timeline (`timeline.trafficSwitches[]` of the activation evidence) names the services it
  moved (`services`: the service, the target it moved to, the one it left, and what the left
  target's drain completed and forced); each pause records `timeline.trafficPauses[]` (service,
  timestamps, `pausedMs`, `released`, and drain counts). There is no public handoff callback on
  `createSystemdSupervisor`: there is one way to route systemd roles. The roles it serves are read
  once (`adapters/systemd-switch-roles.ts`), for the release and for `explain`.
- **Enablement.** Whether a deployment is behind the switch is the node's fact: a node that
  declares a switch (the setting `traffic-switch`) puts every routed systemd role behind
  it, one that declares none sends the routes to the processes as before. `createSystemdSupervisor`
  asks the node (`placesStandbyPorts`), and on a node with a switch every dual-slot routed port of
  the deployment is placed with its standby port (single-instance and unrouted roles need no standby
  port), refusing the placement when the range has none left (`node-binding-standby-port-unavailable`).
  The engine asks preflight refusals before `current` moves or a process is touched
  (`preflightTargetBindingHandoff`), whatever the strategy: a node without a switch refuses a
  zero-downtime release while nothing has changed, and a node whose declared switch does not answer
  refuses a disruptive release of routed roles before its processes restart, rather than after, when
  it would put the routes behind the switch
  (`a-zero-downtime-release-asks-its-handoff-before-current-moves.test.ts`). Both managed
  applications and raw `createSystemdSupervisor` projects take traffic switching automatically for
  every declared systemd route.
- **The front proxy.** Once a release's processes run and before its routes are installed, the
  supervisor settles every routed service on its deployment's port (creating the service the
  first time, moving one routed elsewhere or under other names, each only to a target that answers
  its health path) and names the address the switch listens on (`routeUpstreams`); the node then
  writes those routes' fragments to that address, with `Host` passed through, so the switch picks
  the service by name and path (`route-transaction.test.ts`, `application-roles.test.ts`). The
  fragment, its verification and the node's route registry all read the switch's address. A route
  nginx does not yet send through the switch would go straight to a process that stops during the
  overlap, so a zero-downtime release cannot move it. Before it measures availability the engine
  asks the supervisor why (`routesBypassSwitch`, `engine/run/switch-bootstrap.ts`), and a release
  that hears a reason runs once as one that restarts its processes (`disruptive`), printing the
  reason and the step that follows: the restart puts node-managed routes behind the switch and
  registers the services of project-owned ones, and the next release moves. The declaration is not
  edited for that release; its availability, intent and recovery name `disruptive`. A zero-downtime
  activation that reaches the handoff with such a route still refuses it
  (`traffic-switch-routes-not-behind-switch`), and so does a release once only a project's vhost is
  left to point at a switch that already holds its services. For every route present in the node route registry (`routes.json`) or
  covered by a domain grant (`includeRoot` plus a matching `domainPolicies` entry), the registry
  is the single source of truth (`adapters/systemd-switch-routed.ts`), not the services the switch
  holds: the services are settled before the routes are installed, so a route install that failed
  leaves them held while nginx still goes to the processes, and the next zero-downtime release
  restarts once more and installs them. For ungranted, project-owned routes absent from `routes.json`, the release and
  `explain --node` inspect the node's effective `nginx -T` output fail-closed
  (`traffic-switch/node-nginx-routes.ts`, reusing `parseEffectiveNginxConfig`,
  `resolveNginxProxyUpstream` and `locationPrefix`): every declared domain must have at least one
  `server` block matched by exact case-insensitive `server_name` (wildcards, regex names, and
  `default_server` do not match), and every block of it that serves must reach the switch. A block
  that only redirects is not one that serves, with or without TLS: its `return 3xx` names an
  absolute `https://`, `http://` or `$scheme://` URL and it has no `rewrite`, handler or non-ACME
  `root` — including Certbot `if (...) { return 301 https://...; }` plus `return 404;` and
  `/.well-known/acme-challenge`, and a second name sent to the primary one over TLS (`www` to the
  bare domain). A domain whose every block only redirects carries nothing to the processes and is
  passed over; a route needs at least one domain that serves, and `rewrite`-only redirect blocks
  fail closed. Non-root `pathPrefix` routes require an explicit matching `location <prefix>`
  or `location ^~ <prefix>` (a bare `location /` or exact `location = <prefix>` alone is not enough);
  root (`/`) routes require a `proxy_pass` in `location /` or a `try_files ... @named` fallback in
  `location /` (without `return` or non-HTTP `*_pass`) pointing to a verified named location. Every
  `proxy_pass` covering the route's `pathPrefix` (including overlapping subprefix, exact, regex,
  named, and `proxy_cache` locations; `^~` suppresses regex locations only when no longer plain
  subprefix exists inside the route, and never suppresses named `@` locations; pure static locations
  without `proxy_pass` are ignored) must resolve directly or through a single-server `upstream` block
  (such as one with `keepalive`) to the switch's origin without a `proxy_pass` URI component that
  differs from the enclosing prefix location's raw prefix (including trailing slash, rejecting URI
  suffixes inside regex, exact, or named blocks) and without an internal `rewrite` (any `rewrite`
  other than `redirect` or `permanent`) on non-root routes. The innermost `proxy_http_version` must
  be `1.1`, and in the innermost scope defining any `proxy_set_header`, every `Host` header must be
  `$host`, `$http_host`, or the route's domain. A parse error, unresolved configuration, or unreadable
  `nginx -T` fails closed as not routed through the switch. When a project-owned route is not yet
  routed through the switch, the reason a release restarts and the refusal once only the vhost is
  left both name the exact nginx edit step instead of promising that a release edits nginx
  (`describeRoutesOutsideSwitch`). Boundary:
  `node/route/switched-route-evidence.ts` still reads only `routes.json`. A node `upstreamAlias` in a domain grant names an nginx `upstream` block,
  which must then list the switch's address: the route's verification refuses one that does not,
  and `apps doctor` reports it (`switch-upstream-alias-elsewhere`).
- **What a release will do.** `explain` prints, beside the project, `trafficSwitching` for a
  project whose roles a route serves: the strategy, the node's switch, each routed role with the
  service it is and whether nginx sends its route through the switch (`throughSwitch`), `roles`
  naming every systemd process with its `singleInstance` flag, switching `mode` (`overlap`, `pause`,
  or `unrouted`), and optional `maxPauseMs`, and what the next release does with the traffic —
  `moves-through-switch`, `pauses-through-switch`, `puts-routes-behind-switch` (the disruptive
  first cutover), `restarts-behind-switch`, `restarts-direct`, `decided-by-node` or `refused` with
  the refusal's code and detail (`adapters/systemd-switch-explain.ts`). The switch is the node's,
  so the two halves say what each knows. The project's `explain` reads no
  node: the switch is `not-asked`, `throughSwitch` is null, and the release is what the declaration
  alone decides (a role without a route, a role without HTTP readiness) or `decided-by-node`.
  `explain --node` asks the node `apps deployment-traffic` (`deployment/deployment-traffic.ts`)
  the way it asks for its facts, requesting opt-in `deployment-traffic-read/v2` (which adds
  `routeWriters`, `hasNodeRouteGrants` and `devBuild`) and falling back to the unchanged
  `deployment-traffic-read/v1` schema (the command's default for older callers, with verified
  project-owned routes now also included in `routesThroughSwitch`) when a node does not accept
  `--trafficSchema`. On a `disruptive` release whose unrouted routes are all project-owned, `explain --node`
  reports `restarts-direct` rather than `puts-routes-behind-switch`, because the release registers
  services in the switch without editing a project-owned vhost. Before a project's first release is
  written to `catalog.json`, `readThisNodeDeploymentTraffic` has no cataloged domains to match
  against `nginx -T`, so `throughSwitch` stays `false` until the first `disruptive` release. The
  node answer reports the switch `answering` with
  its address and version, or `unavailable` with the reason — `switch-undeclared`,
  `switch-not-answering`, or `node-unanswered` with the node's words — and the routes sent through
  it (both node-installed routes from `routes.json` and verified ungranted project-owned routes). It takes every role as changed: which roles the next release changes is
  known only once it is built.
- **What a row of `apps` says.** A row of `host-apps-snapshot/v3` whose target a route serves says
  where the node sends that traffic (`traffic`): `switch` with each route's service, slot, target
  and whether a target it left still drains; `direct`; or `unavailable` with the reason and
  detail. The switch is read once per snapshot (`traffic-switch/node-routes.ts`); a snapshot of a
  catalog other than the node's own reads no switch and its rows carry no `traffic`. A `v2` reader
  is not shown the field. `readExpectedSwitchServices` (used by `readNodeTrafficSwitch` in
  `node/read/traffic-switch-read.ts` with at most one lazily memoized `nginx -T` read per call, and
  by `apps` snapshots via `traffic-switch/node-routes.ts` / `host-apps/operator.ts`, each snapshot
  lazily memoizing its own read; `apps doctor` invokes `readNodeTrafficSwitch` plus
  `operator.snapshot()`, so it runs `nginx -T` up to twice without warmup and up to three times
  when CPU warmup runs an extra snapshot) also
  includes verified project-owned routes from `catalog.json` when an effective-nginx reader is
  supplied, skipping any route already in `routes.json`. `host-apps-snapshot/v4` rows also
  carry declared catalog `routes` (each with live side-effect-free `switchBinding`: `bound`,
  `missing`, `target-mismatch`, `host-conflict`, `switch-absent`, or `not-measured`) and target
  `healthProbe` (`kind`, `path`, `url`), stripped automatically in `v3`/`v2` projections
  (`host-apps/row-traffic.ts`, `traffic-switch/declared-route-binding.ts`). The same declared
  routes, `healthProbe` and `switchBinding` fields are projected additively into `node-routes-read`
  (`node/route/routes-read.ts`), `node-snapshot` `apps-section/v1` (`node/snapshot/providers-core.ts`)
  and `NodeAppSummary` (`node/read/apps-logs-facade.ts`).
- **Migration, sibling invariant, reconciliation and ingress parity.** Legacy unscoped keys
  (`<deployment-id>-<environment>-<route-id>`) are migrated atomically in place via
  `POST /v1/services/{name}/rename` only when target, hosts and path prefix unambiguously match the
  owning deployment (`traffic-switch/service-migration.ts`: `migrateOwnedLegacySwitchServices` at
  activation start, `migrateNodeLegacySwitchServices` during node install and reconcile). Before
  switching traffic, deployments verify zero cross-project service or host collisions
  (`assertNoSwitchServiceCollision`), and after switching they verify every sibling deployment's
  active switch routes remain intact (`assertSiblingSwitchRoutesPreserved`). `apps reconcile` runs
  `reconcileNodeTrafficSwitch` (`host-apps/reconcile-switch.ts`) to migrate owned legacy keys,
  health-check and restore missing routes of proven-running catalog targets, and audit node-wide
  `catalog <-> devkit-switch <-> nginx` parity (`traffic-switch/node-parity.ts`:
  `nginx-switch-host-unrouted`, `switch-service-nginx-bypass`, `switch-service-orphaned`,
  `switch-service-legacy-name`), which also surfaces in `apps doctor` and `inspectTrafficSwitchNode`.

## Not covered

- HTTP/2 to the targets or from the front proxy; the switch speaks HTTP/1.1.
- Several targets per service at once (load balancing, canary weights): a service has one
  active target and the ones draining.
- Moving an open WebSocket or stream from one switch process to the next: a handover lets it run
  on the old process until `--shutdown-timeout`, then ends it in order (1001, the end of the
  stream); a restart closes a WebSocket at once. The client reconnects.
- A handover while a deploy runs or a service is paused for longer than 150 s: the update waits
  that long and is refused as `traffic-switch-busy`.
- `explain` cannot say which roles the next release changes, so it judges every role as changed.
- Installing the switch on a node updated from a source other than signed GitHub Releases.
