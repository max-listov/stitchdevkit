---
title: Traffic switch migration playbook
description: "Step-by-step path to move an HTTP application with a project-owned nginx vhost onto devkit-switch, rehearse on a sibling stage environment, and verify zero-downtime releases."
type: architecture
status: active
created: 2026-12-16 16:25 +04:00
updated: 2026-12-16 19:57 +04:00
---

# Traffic switch migration playbook

By default a project owns its nginx virtual host ([`node-control-plane.md`](./node-control-plane.md)). This playbook walks
through moving such an application from `disruptive` restarts to `zero-downtime` releases behind
`devkit-switch` without handing the entire vhost to a node domain grant, rehearsing on a sibling
`stage` environment on the same node, and reading the resulting availability evidence.

For switch internals, control endpoints and update semantics, see
[`traffic-switch.md`](./traffic-switch.md). For strategy selection, see
[`availability-and-switching-policy.md`](./availability-and-switching-policy.md).

## 1. Move a project-owned nginx vhost behind `devkit-switch`

When a node has no `routes.includeRoot` or matching `routes.domainPolicies` entry for a
deployment's domains, DevKit does not write nginx files or `routes.json` entries for that
deployment. Follow this order so nginx never forwards to a service the switch has not registered
yet:

1. **Declare and install `devkit-switch` on the node.** Create `/etc/stitchdevkit/traffic-switch.json`
   with a loopback `listen` address (see [`traffic-switch.md`](./traffic-switch.md#node-installation)):

   ```json
   { "schema": "node-traffic-switch/v1", "listen": "127.0.0.1:8080" }
   ```

   Run `devkit update` on the node (or, on a node running a working-tree dev build where `devkit update`
   is held, re-run `bun run dev:deliver --local --confirm` or `--ssh <alias> [--allow-production] --confirm`
   from the StitchDevKit checkout; see [`dev-delivery.md`](./dev-delivery.md#end-to-end-production-release-from-a-working-tree)).
   Even when the node already runs the latest signed release,
   `devkit update` reconciles the declared switch binary, systemd units and sockets (use
   `devkit update --check` to inspect drift without writing). Verify the running switch with
   `devkit apps doctor` or:

   ```bash
   curl --unix-socket /run/devkit-switch/control.sock http://switch/v1/status
   ```

2. **Release once to register services in the switch.** Keep the declaration as it is. A release
   on a node whose switch answers while nginx still sends the routes straight to their processes
   cannot move traffic through the switch, so a `zero-downtime` release runs once as one that
   restarts its processes (`disruptive`) and prints why (`⚠ zero-downtime release restarts once:
   …`) with the nginx step that follows; a `disruptive` declaration does the same by itself. DevKit
   starts the roles, settles each routed service in `devkit-switch` on its canonical port and writes
   the deployment to `catalog.json`, without editing the project-owned vhost. The measured
   availability, the activation intent and the result name `disruptive` for that release.

   Before that first release, `devkit explain -e <env> --node` reports `restarts-direct` for a
   project-owned route (`puts-routes-behind-switch` when a route is node-managed) with `detail`
   naming the restart and the nginx step. Once the switch holds the services and only the vhost is
   left, a `zero-downtime` release is refused with `traffic-switch-routes-not-behind-switch` naming
   the exact nginx edit step below, because a second restart would change nothing.

3. **Point the project-owned nginx vhost at the switch.** Replace the direct application port in
   `proxy_pass` with the switch's loopback address (either directly or through a single-server
   `upstream` block), keeping HTTP/1.1 and forwarding `Host`.

   **Option A — direct `proxy_pass` (simplest):**

   ```nginx
   server {
       listen 443 ssl;
       server_name app.example.invalid;

       location / {
           proxy_pass http://127.0.0.1:8080;
           proxy_http_version 1.1;
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto $scheme;
       }
   }
   ```

   **Option B — single-server `upstream` with HTTP/1.1 keepalive (plain HTTP):**

   Keep `keepalive_timeout` below the switch's `--idle-timeout` (75 s), and clear `Connection` so
   nginx reuses upstream HTTP/1.1 connections:

   ```nginx
   upstream devkit_switch {
       server 127.0.0.1:8080;
       keepalive 64;
       keepalive_timeout 60s;
   }

   server {
       listen 443 ssl;
       server_name app.example.invalid;

       location / {
           proxy_pass http://devkit_switch;
           proxy_http_version 1.1;
           proxy_set_header Connection "";
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto $scheme;
       }
   }
   ```

   **Option C — WebSocket / upgrade support:**

   Define `map $http_upgrade $connection_upgrade` inside `http {}` (omitting the `map` causes
   `nginx -t` to fail with `unknown "connection_upgrade" variable`):

   ```nginx
   map $http_upgrade $connection_upgrade {
       default upgrade;
       ''      '';
   }

   upstream devkit_switch_ws {
       server 127.0.0.1:8080;
       keepalive 64;
       keepalive_timeout 60s;
   }

   server {
       listen 443 ssl;
       server_name app.example.invalid;

       location / {
           proxy_pass http://devkit_switch_ws;
           proxy_http_version 1.1;
           proxy_set_header Upgrade $http_upgrade;
           proxy_set_header Connection $connection_upgrade;
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
           proxy_set_header X-Forwarded-Proto $scheme;
       }
   }
   ```

   **Caching and buffering note:** `proxy_buffering off;` disables nginx response caching and
   conflicts with `proxy_cache`. Omit `proxy_buffering off;` inside cached locations (such as
   generated-image caches), and still point `proxy_pass` inside every cached or regex location at
   `devkit-switch` rather than the process port.

4. **Test and reload nginx:**

   ```bash
   nginx -t && systemctl reload nginx
   ```

5. **Confirm `throughSwitch` before flipping to `zero-downtime`.** Switch the declaration to
   `zero-downtime` (with `availabilityMeasurement`, see section 2 and 5) and run:

   ```bash
   devkit explain -e <env> --node
   devkit apps doctor
   ```

   Expect `throughSwitch: true` for every routed role, `release: moves-through-switch` (or
   `pauses-through-switch` for `singleInstance`-only roles), and `slot: canonical` for each route
   in `devkit apps doctor`.

### Rules `throughSwitch` checks on project-owned vhosts

DevKit reads `nginx -T` fail-closed (`packages/sdk/release/src/traffic-switch/node-nginx-routes.ts`)
only for ungranted routes absent from `routes.json`:

| Check | Accepted | Rejected (fail-closed) |
|---|---|---|
| `server_name` | Exact case-insensitive match for every declared domain | Wildcards, regex `server_name`, or `default_server` only |
| HTTP-to-HTTPS redirect blocks | Plain HTTP (`!ssl`) server with `301`/`302`/`307`/`308` to `https://...` (including Certbot `if (...) { return 301 ...; }` + `return 404;` and `/.well-known/acme-challenge/` `root`) and no handlers/`rewrite`/non-ACME `root` | TLS `server` blocks, `rewrite`-only HTTP redirects, subpath-only redirects beside non-ACME `root` |
| Root route (`pathPrefix: '/'`) | `proxy_pass` inside `location /`, or `try_files ... @named` inside `location /` (without `return` or non-HTTP `*_pass`) targeting a verified `@named` block | `location /` with `return 503;` or static-only content even when `location /api/` points at the switch |
| Non-root route (`pathPrefix: '/api'`) | Explicit `location /api` or `location ^~ /api` (with or without trailing slash) | Only `location /` or exact `location = /api` (does not cover `/api/*`) |
| Overlapping locations | Pure static locations without `proxy_pass`; overlapping subprefix, exact `=`, regex `~`/`~*`, named `@`, and `proxy_cache` locations pointing at the switch | Any overlapping `proxy_pass` pointing directly at the app port (`^~` suppresses regex only when no longer plain subprefix exists inside the route, and never suppresses named `@` locations) |
| Upstream target | Direct `http://<listen>` or single-server `upstream` block resolving to the switch's origin | Multi-server `upstream`, direct process port, or unresolved `upstream` |
| URI prefix preservation | No URI suffix (`proxy_pass http://127.0.0.1:8080;`), or a URI suffix identical to the enclosing prefix location's raw prefix including trailing slash | Mismatched slash or rewritten path (for example `location /api/ { proxy_pass http://127.0.0.1:8080/api; }` or `proxy_pass http://127.0.0.1:8080/;`), URI suffix inside regex/exact/named blocks, or internal `rewrite` (anything other than `redirect`/`permanent`) on a non-root route |
| HTTP version | Innermost `proxy_http_version 1.1;` (`http`, `server`, or `location`) | Missing `proxy_http_version` or `1.0` |
| `Host` header inheritance | Innermost scope containing **any** `proxy_set_header` sets `Host` to `$host`, `$http_host`, or the exact domain (every `Host` entry if repeated) | Adding `proxy_set_header X-Real-IP $remote_addr;` inside `location` without repeating `proxy_set_header Host $host;` (nginx drops all outer `proxy_set_header` directives), or setting `Host ""` / `$proxy_host` / another host |
| Config readability | Clean parse with zero unresolved entries | Missing `nginx`, timeout, parse error, or unresolved `nginx -T` |

**Alternative — node-owned domain grant:** configure `routes.includeRoot` and a matching entry in
`routes.domainPolicies` inside `apps-profile.json` so DevKit generates and owns the nginx fragment.
For any route present in `routes.json` or covered by a domain grant, `routes.json` remains
authoritative over `nginx -T`. Keep a project-owned vhost when your config relies on custom
directives not represented in grant fields (such as `proxy_cache` zones).

**Boundary:** `packages/sdk/release/src/node/route/switched-route-evidence.ts` still reads only
`routes.json`.

## 2. Rehearse on a sibling `stage` environment on the same node

Before changing `production`, deploy a sibling `stage` environment on the same node:

- **With `defineApp` (`stitchdevkit/app`):** declare an `environments` map to define
  per-environment overrides and enforce an allowlist. When `environments` is declared, unknown
  `-e <env>` names fail closed with `app-environment-undeclared`; when `environments` is omitted,
  `-e <env>` expands the declaration under that environment name with no overrides. Override
  per-environment settings such as `processActivation`, `availabilityMeasurement` and `env` inside
  `environments.stage`. Keep `sshAgent` (`'none'` or `'allowed'`) at the **top level** of
  `defineApp` — it is not a per-environment field.
- **With `defineManagedApplicationRelease` (`stitchdevkit/release`):** omit `observation` for the
  primary `production` deployment, and export a separate `defineManagedApplicationRelease`
  declaration with `observation: { deploymentId: 'primary', environment: 'stage' }` (along with
  matching `stage` domain entries in `.passport.json` and matching declaration tests). `-e <env>`
  does not switch between separate declarations (a mismatched `-e` fails with
  `deployment-binding-environment-undeclared`); run commands against the separate `stage`
  declaration or runner.

Keep every host-level resource distinct between `stage` and `production`:

| Resource | Requirement |
|---|---|
| Environment file | `<envRoot>/<projectId>/<env>.env` (`envRoot` defaults to `/etc`, so `/etc/<projectId>/stage.env`, mode `0600`) |
| Runtime root | Separate root per environment (two deployments cannot share a runtime root; `releases/`, `state/` and `current` derive from it) |
| systemd `unit` | Unique unit name per environment (never reuse a `production` unit name; DevKit also creates `<unit-stem>-standby.service`, for example `app-web-standby.service` from `app-web.service`, during dual-slot overlap) |
| Ports | Distinct canonical ports **plus** free port range headroom for standby ports (`devkit-standby:*`) on every dual-slot routed role (`singleInstance` and unrouted roles do not reserve standby ports) |
| Domain, TLS & vhost | Distinct hostname, TLS certificate, and nginx `server` block (or separate vhost file) pointing at `devkit-switch` |
| Availability check | `availabilityMeasurement` is mandatory for `zero-downtime` (`devkit doctor` and `release:check` block without it, and forbid combining `availabilityMeasurementNotApplicable` with `zero-downtime`) |

Bootstrap the sibling environment with `devkit setup` (step 1 runs `bind` automatically when no
binding exists yet; replace `--node <ssh-alias>` with `--local` when running on the node itself), or
bind it separately first with `devkit bind <env> --node <ssh-alias>` (`devkit bind` takes the
environment name positionally and always requires `--node`, not `--local`):

```bash
devkit bind stage --node <ssh-alias>
devkit setup -e stage --node <ssh-alias> --env-file ./stage.env
```

If a first release fails during activation (for example `candidate-unhealthy` before the first
serving generation is settled), DevKit automatically unwinds the unsettled initial release (or
clears it at the end of `admitRelease` on the next `auto`/`bootstrap` deploy once maintenance
admission passes) and reports `Next: devkit deploy -e stage` instead of `devkit rollback`.

## 3. Role-to-role HTTP calls

When one role calls another routed role over HTTP (for example a web frontend calling a
`singleInstance` API), send plain HTTP/1.1 requests to `http://<DEVKIT_TRAFFIC_SWITCH_ADDRESS><path>`
with an explicit `Host` header instead of connecting straight to the target's loopback port. See
[`traffic-switch.md` — Role-to-role calls](./traffic-switch.md#role-to-role-calls) for the exact
variable lifecycle (`TRAFFIC_SWITCH_ADDRESS_ENV`), client requirements (`node:http` `request` or
`undici.request`), and idle keep-alive retry rules.

## 4. Run the source gate before `devkit setup` and `devkit deploy`

`devkit setup` step 4 (`deploy`) executes target gates, build, activate and verify on the target
node; it does not run the source-checkout gate attestation required by `productRelease`. When your
repository declares `productRelease`, run the gate first:

```bash
devkit verify --gate .
devkit setup -e stage --node <ssh-alias> --env-file ./stage.env
```

For subsequent releases of an already bound environment, run `devkit verify --gate .` before
`devkit deploy -e stage` to avoid a `release-gate-unproven` refusal.

## 5. Measure and read zero-downtime results

### Built-in `httpAvailabilityMeasurement`

```ts
import { httpAvailabilityMeasurement } from 'stitchdevkit/release';

export const availabilityMeasurement = httpAvailabilityMeasurement({
  probeId: 'public-health',
  targets: [
    {
      id: 'public-health',
      url: 'https://stage.example.invalid/health',
      headers: { Host: 'stage.example.invalid' },
    },
  ],
  sampleIntervalMs: 500,
  preWindowMs: 2_000,
  postWindowMs: 3_000,
  timeoutMs: 30_000,
  requestTimeoutMs: 700,
});
```

- The sampler issues one `GET` per target on a kept-alive `node:http` / `node:https` agent (not
  `fetch`, because Bun's `fetch` automatically retries idempotent `GET` requests on a reset pooled
  connection and would mask `ECONNRESET`).
- **`requestTimeoutMs` vs `singleInstance` pauses:** `requestTimeoutMs` defaults to `700` ms and
  is the deadline that separates a fast answer from a slow one, not an available path from an
  unavailable one. During a `singleInstance` pause, `devkit-switch` holds incoming requests until
  `resume` succeeds instead of returning `502`. A held probe keeps waiting past its deadline, up to
  `answerBoundMs` (ten sample intervals within `timeoutMs` when not named), and the ready answer it
  gets is a slow sample: counted in `slowAnswers`, outside every outage interval, and printed as
  `no interruption observed · N slow answer(s), slowest Xs over a Ys deadline`. A pause longer than
  the bound is an outage named `no answer within <bound>ms (TimeoutError)`.

### Running external traffic during a rehearsal

Send steady requests through nginx during `devkit deploy -e stage` and classify failures
separately:

- **HTTP 5xx and `X-Switch-Reason`:** switch-generated errors carry `X-Switch-Reason` (for example
  `upstream-unreachable`, `drain-deadline`, `paused-queue-full`, `paused-wait-exceeded`; see
  [`traffic-switch.md` — Proxy behaviour](./traffic-switch.md#proxy-behaviour)). Expect zero 5xx
  during a clean dual-slot cutover or bounded `singleInstance` pause.
- **Connection resets (`ECONNRESET`):** indicates a dropped connection rather than a queued wait;
  prefer non-retrying HTTP clients when probing so resets are not hidden.
- **Latency spike without error:** expected for `singleInstance` roles during `pause` / `resume`,
  bounded by `pausedMs`.

### Reading `serviceAvailability` and `processActivation.timeline`

- `processActivation.interruptionMs` is recorded as `null` for switch handoffs rather than an
  assumed `0`. Actual user-visible availability lives in `serviceAvailability`:
  - `status`: `'measured' | 'not-measured' | 'unavailable' | 'incomplete' | 'observer-failed'`
  - When `'measured'`: `interruptionMs` (upper bound in ms), `resolution` (`sampleIntervalMs`,
    `slowestSampleMs`), `coverage` (`startedAt`, `finishedAt`), `sampleCount`, `readySamples`,
    `unreadySamples`, `slowAnswers` when a ready answer missed the deadline (`samples`,
    `slowestAnswerMs`, `deadlineMs`), and `intervals[]` (`startedAt`, `finishedAt`, `durationMs`,
    `reasons`, `unreadySamples`).
- `processActivation.timeline.trafficSwitches[]` (at most 2 entries):
  - `generation`: `'candidate' | 'final'`
  - `observedAt`: UTC timestamp
  - `services[]` (optional): `service`, `target`, `previous` (`string | null`), `drain`
    (`{ completed, forced } | null`)
- `processActivation.timeline.trafficPauses[]` (optional):
  - `service`: switch service name
  - `pausedAt`, `resumedAt`: UTC timestamps
  - `pausedMs`: integer pause duration in ms
  - `released`: count of held requests released on resume
  - `drain`: `{ completed, forced } | null`
