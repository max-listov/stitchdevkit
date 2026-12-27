---
title: Node observation contract
description: Unified multi-section node snapshot, segmented event stream, stateless journald target logs, L7 route request logs and sliding metrics, dual-projection evolution rules, and local read socket permissions.
type: architecture
status: active
created: 2026-12-09
updated: 2026-12-26 23:20 +04:00
---

# Node Observation Contract

A single, versioned read contract for external fleet observers reading a node over the local Unix
socket (`/run/stitchdevkit/node-read.sock`) or the StitchWire observation service
(`stitchdevkit.node-observation`).

## Five operations and versioned capabilities

1. **`node-snapshot-read` (`node-snapshot/v1`)** — multi-section state snapshot across ten
   independent sections (`node`, `apps`, `releases`, `runs`, `memory`, `gate`, `stands`,
   `trafficSwitch`, `scheduled`, `units`). When the traffic switch answers, `trafficSwitch.l7`
   additively carries its sliding 15-minute L7 metrics (`NodeRouteL7Metrics`), or `null` when no
   metrics are available.
2. **`node-events-read` (`node-event-page/v1`, `node-event/v1`)** — segmented on-disk event stream
   (`ne1_<epoch>_<sequence>`) with long polling (`waitMs <= 25_000`) and reference pointers (`ref`)
   to detailed read operations (`host-app-failure-read`, `node-release-observation-read`,
   `node-release-receipt-read`, `node-release-log-read`, `node-target-log-read`,
   `node-route-logs-read`, `node-snapshot-read`).
3. **`node-target-log-read` (`node-target-log-page/v1`)** — journald log reader for declared DevKit
   targets using stateless cursors (`tl1_<base64url>`), byte budgets (`maxBytes <= 1 MiB`), and
   `not-found` refusal for undeclared host units.
   `from: 'tail'` answers with the last lines of the log or of its `since` window. `from: 'head'` and
   `from: <instant>` answer with the first ones, of the whole log or from that moment on, and
   `newerCursor` goes on from there. A log file on macOS is searched by the times of its lines
   (`log-file-instant.ts`), so the moment is found in a file of any size; a file without times is read
   from its beginning.
   The byte limit starts at the requested boundary. Tail and older reads keep the newest
   adjacent entries, head and newer reads keep the oldest. All pages return lines in chronological
   order. Only an oversized first entry is marked `truncated`. The page's `omittedBytes` counts
   both the truncated suffix and whole lines deferred to the next page.
   `journalctl` is asked only for the fields a page reads (`--output-fields=MESSAGE,PRIORITY,_PID,_TRANSPORT`,
   the cursor and the time come with every entry), and the binding digest each cursor carries is
   computed once per binding (`target-log-cursor.ts`): hashing it again for every line, and parsing
   every field journald keeps, were most of the 50 ms of a core a 200-line page cost the resident.
4. **`node-route-logs-read` (`node-route-logs-page/v1`)** — read-only L7 HTTP request log and
   sliding metrics reader using stateless cursors (`rl1_<base64url>`), strict `limit <= 500` and
   `maxBytes <= 512 KiB` ceilings, and optional `includeMetrics` (`windowMinutes` 1–60, default 15).
   - **Sources:** combines `devkit-switch` (`GET /v1/requests`, `GET /v1/metrics`) and
     project-scoped nginx access logs resolved from `profile.routes.logging` (`scope === 'project'`,
     strictly excluding `shared-security` access logs) and effective nginx servers (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, never following symlinks). When `source: 'all'` reads both, nginx
     entries matching a route already served by `devkit-switch` are suppressed to prevent
     double-counting.
   - **Automatic attribution and secret exclusion:** maps `host` + longest `pathPrefix` (and switch
     service names) to `(projectId, deploymentId, environment, routeId)` from `catalog.json` and
     `routes.json` without manual dictionaries. Query strings, fragments, headers and unsafe request
     IDs are stripped; `durationMs` and latency quantiles stay `null` (never fabricated `0`) when a
     plain `combined`/`vhost_combined` nginx format omits `$request_time`.
   - A log is read by the `log_format` the nginx configuration declares for it, whatever its keys are called.
     A log written in a format nobody declares is not guessed at: `detail` names the format. The reader is
     `nginxLineReader(format)` of `stitchdevkit/release/read-only`; it answers for one line with `at`, `status`,
     `method`, `path`, `host`, `requestId`, `agent` and `durationMs`, `null` for what the format does not write,
     and with `null` for a line the format could not have written. `path` there is the target as it was asked
     for: `node-route-logs-read` removes its query, and a program that shows it has to do the same.
   - **Honest status:** returns `status: 'not-configured'` when neither switch nor project nginx
     access logs exist on the node, `status: 'unavailable'` when configured sources cannot be read,
     `status: 'gap'` on switch restart/handover (`switch-restarted`), ring eviction (`ring-evicted`),
     log rotation (`log-rotated`) or invalid cursor (`cursor-invalid`), and `events` / `idle`
     otherwise.
5. **`node-release-history-read` (`release-history/v1`)** — every release the machine made, deployments and
   publications, as a page of the list or as what changed since a mark
   ([release-history.md](./release-history.md#reading-it-from-another-machine)).
6. **Capabilities** — `node.capabilities` lists versioned `{ id, version }` pairs (including
   `node-route-logs-read` v1) so observers check explicit capability declarations instead of
   inferring support from package versions or error strings.

## Evolution rules and dual projections

Every node contract object is declared once via `contractObject`, `openEnum`, and `closedEnum` in
`packages/sdk/release/src/contract/node-contract-shape.ts`:

- **Writer (`writer`)** validates emitted payloads with `z.strictObject` and exact known enum sets.
- **Reader (`reader`)** ignores unknown future keys (`z.object`), folds unknown `openEnum` values to
  `{ value: 'unknown', raw }`, and keeps closed enumerations (`condition`, section envelope
  `status`, event/log page `status`) strictly bounded.
- **Frozen reader JSON Schemas** live under `contracts/node/*.v1.reader.json`. Additive fields and
  new `openEnum` values pass every frozen reader schema; removing a property or changing a closed
  enum requires a new section major version.

### Closed coarse condition paired with open operational state

Operational states (`apps[].state`, `stands[].state`, `scheduled[].timerState`) are open enums.
Each entry pairs its fine-grained state with a closed `condition`
(`serving | not-serving | transitional | absent | unknown`) so an older observer still classifies
health accurately when a newer node introduces a new state value.

### Unknown operations and unknown request fields

- An unrecognized `operation` on the resident socket returns `status: 'refused'` with
  `reason: 'unsupported-operation'` instead of `invalid-request`.
- Unknown top-level request fields on `node-snapshot-read`, `node-events-read`,
  `node-target-log-read`, `node-route-logs-read` and `node-release-history-read` are stripped and echoed back in
  `ignoredFields: string[]`.
- Adding a new operation to `stitchdevkit.node-observation` does not bump
  `NODE_OBSERVATION_REVISION` (`'4'`); only breaking changes to an existing operation bump the
  service revision.

## Section isolation, revisions, and list+watch ordering

- Each section of `node-snapshot/v1` is wrapped in a `SectionEnvelope` with closed status
  `ok | unchanged | unavailable | not-applicable | unsupported` and `majors: { served, supported, retiring }`.
- Section providers execute in isolated error boundaries: a setting that cannot be read (for example
  `run-budget`) degrades only the affected section to `unavailable` while sibling sections
  return `ok`.
- When `accept` omits a section, the node serves the oldest supported major (`1`).
- Passing previously observed section SHA-256 digests in `known` yields `status: 'unchanged'`
  without resending section payloads. Passing `acceptGzip: true` wraps the snapshot in
  `node-snapshot-gzip/v1`. The resident compresses synchronously (Bun's asynchronous zlib took 11 to
  22 ms of a core for a 144 KB snapshot that compresses to the same bytes in under one) and goes
  straight to the gzip payload when it fits both budgets without serializing an unused uncompressed
  JSON copy first; the reader expands asynchronously, so its timeout still ends an expansion that
  would not stop.
- Within a single `node-snapshot-read`, systemd observations are shared across `apps`, dev-stand
  roles and boot-start inspection via a request-scoped `AsyncLocalStorage` batch
  (`node/snapshot/scoped-systemd-observations.ts`, never cached across requests), and
  `trafficSwitch` queries its socket and service state in one `systemctl show` call.
- `canonicalJson` (`packages/sdk/src/canonical-serialization.ts`) validates and emits canonical JSON
  in a single pass without cloning intermediate objects or calling `Object.defineProperty` per key,
  preserving all depth, node, byte, cycle, accessor and `-0` refusals.
- `eventCursor` is captured **before** assembling sections so an observer following
  `node-events-read` from `snapshot.eventCursor` gets at-least-once delivery and reconciles
  idempotently by `sectionRevision`.

## Event stream and long-poll admission

- Events live under `<stateRoot>/node-events/` in 4 MiB JSONL segments bounded by 7 days and 64 MiB
  total retention, with a random 64-bit `epoch` in `meta.json` and persisted source `watermarks.json`.
- The resident indexes its sources into the stream on every change it watches (including
  `release-memory-pauses/` pause records and history, ignoring lock files) and on a rescheduling
  fallback timer: every two seconds while runs or memory pauses are active, and every ten seconds
  while idle. The application control and failure journals it reads there are parsed again only when
  a file's `dev:ino:size:mtime:ctime` moves: an append grows a file and a rotation renames one, and
  checking every line of an unchanged journal against its schema every two seconds was most of the
  resident's CPU on a node that asked it little.
- The file work of that pass is synchronous: the journals, the watermarks, the run admission
  registry and run policy, the memory pause records, the quiet check of the release observation and
  the kernel locks it takes. Each asynchronous file call in Bun is a round trip through its thread
  pool that costs more than the call, and a pass of about a hundred such calls cost 7 ms of a core
  where it now costs 4, thirty times a minute.
- A read of the stream parses a segment once and then only past where it ended: a segment grows
  only by an append and leaves only by an unlink, so the same inode at the same size and time holds
  the same events. A segment whose bytes before that end are not a line's end, or that is not the
  inode held, is read whole again; a line half written still answers `journal-corrupt` until it ends.
  Each events poll had read and validated the whole segment, three and a half megabytes and nine
  thousand records, a quarter of the resident's time.
- Cursors that fall behind retention return `status: 'gap'` with `reason: 'retention'`; a wiped or
  reinitialized journal directory returns `reason: 'epoch-changed'`; malformed segments return
  `reason: 'journal-corrupt'`.
- Long-polling requests (`waitMs > 0`) use a dedicated waiter pool (`MAX_WAITING_READ_REQUESTS = 4`)
  separate from unary concurrency (`MAX_CONCURRENT_REQUESTS = 8`). Excess waiters have `waitMs`
  clamped to `0` and answer immediately so unary `node-snapshot-read` calls are never blocked.

## What the sections and the stream carry

- **`apps`** names, per application, its last finished start, stop, restart or remove as
  `lastControl`: when, the action, the surface, the outcome, who asked (`actorKind` and `actor` in
  words), the StitchWire `caller` of a typed call and the detail; `null` when the control journal
  holds none. A stand's or quick run's record is matched by unit, a catalog restart by selector.
- **`stands`** has, besides one item per role (`items`, each with the root the stand is declared
  in as `projectRoot`, and the repository, working directory and active time of its unit from
  `apps`; a stand the declaration does not name makes the section unavailable), whether the node declares stands at all
  (`policyConfigured`), whether it parks idle ones by itself (`autoParkEnabled`) and one entry per
  stand (`stands`): its lifecycle (`hot | idle | cold | pinned`), since when, whether it is
  permanent, its pin with reason, author and time, and the bytes a park would free and last freed —
  what `node-dev-stands-read` answers. A stand held hot by a run is hot since the earliest of the
  run's admission (`activity.activeRunsSince`) and a source change still inside the idle window,
  never since the read. A run without an admission keeps a stored hot `since` when available.
  If none of these times is known, `since` is null. Only a run whose working
  directory is in the stand's tree counts (`activity.activeRuns`).
- **`app.control`** in `apps` is one request to start, stop, restart or remove an application of
  the node, as the control journal recorded it: phase `requested` before it runs and `finished`
  with its outcome, the target, who asked and from where (subject `app` with id
  `<target kind>:<target id>`). Section "Control journal" of
  [dev-stands.md](./dev-stands.md#control-journal) names the record.
- **`memory`** names, for each held pause, the run that holds it (`pid`, `label`, `project`, `kind`,
  `expectedReturnAt`), and lists each run's closed pause as the node recorded it (`pauseRuns`: the
  stands with their reasons, `endedAt`, `interrupted`, the outcome `returned | started-again |
  left-down | started-externally`). These are the records `node-stand-pauses-read --json` writes;
  the command, the section and the published reader (`CompatibleNodeMemoryPauseSnapshotSchema`) take
  them from one declaration, `release/src/contract/node-memory-pause-contract.ts`.
- **`releases.publications`** are this machine's publications, from the journal
  `publication-observe` writes; a publication has no deployment, so `deploymentId` and `environment`
  carry its package and registry, and `packageName`, `registry`, `version` and `stage` name them.
  The newest two hundred transitions are folded again only when the journal moved: a record enters
  `entries/` by a rename and leaves by an unlink, and either moves the directory's `mtime`. A journal
  that changed within the last second is folded on every read, because a file timestamp comes from a
  coarse clock and two changes in one tick read the same.
- **`memory`** and the run places read `release-memory-pauses/history.jsonl`, and the indexer reads
  `run-arrivals.json`, parsed again only when a write replaced the file (`system/file-parse-memo.ts`,
  by its `dev:ino:size:mtime:ctime`): both are written whole by a rename and read far more often.
- **The stream** carries `run.queued`, `run.started` and `run.finished` for every run the node admits
  (`ref`: `node-snapshot-read` of `runs`), `memory.paused` and `memory.resumed`, and one
  `release.transition` in `releases` for each transition of a publication (`data.publication: true`,
  `ref`: `node-snapshot-read` of `releases`). The snapshot and the stream share the same queue
  selection. Default discovery includes the account queue. An explicitly named profile confines
  discovery to its own directory, even if its path matches the installed profile.

The node retains the latest queue entries and admissions in `run-arrivals.json` beside the live
queue (at most 256 records and 256 KiB). The first read establishes a baseline. Later reads merge
new arrivals with live holders and waiters, so a command that finished between reads still emits
its start and finish. The live queue alone decides whether a place is held. A reader that falls
behind retention or loses access to this file can miss short runs. The node watches committed
inputs in the selected queue and ignores its own catalog and release index locks.

## Metric availability evidence

When cgroup metrics (such as `IOReadBytes`, `IOWriteBytes`, or run scope `CPUUsageNSec` /
`MemoryCurrent`) are unavailable because accounting is disabled or a scope exited, the node emits
`null` alongside `metricEvidence: { status: 'unavailable', reason }` and never substitutes `0`.

## Socket access and peer audit

The local read client, resident service and installation use the same platform paths.
With no `socketPath`, `createLocalResidentNodeReadDelivery()` uses the account's
`Library/Application Support/StitchDevKit/apps/run/resident-read.sock` on macOS and
`/run/stitchdevkit/node-read.sock` on Linux. A staged node resolves the default
under its own root. An explicit socket path is used as given.

- On Linux hosts, installation ensures system group `stitchdevkit-read`.
- The resident service runs as `root:root` so StitchWire owner sockets (`node-observation.sock`,
  `runtime-owner.sock`, `consumer-update-authority.sock`) live inside the isolated `0700 root:root`
  directory `/run/stitchdevkit/wire/`, while the read-only local socket (`node-read.sock`) is
  atomically linked with `0660 root:stitchdevkit-read` inside `0750` `/run/stitchdevkit`.
- On Linux under Bun, local socket connections inspect kernel `SO_PEERCRED` (`uid`, `gid`, `pid`)
  and record `callerUid` in `resident-node-read-audit/v1`.

## Public consumer entrypoints

- `stitchdevkit/release/contracts` (browser-safe, `zod` only): tolerant reader schemas and types
  for all snapshot sections, events, target logs, route L7 logs and metrics (`node-route-logs-page/v1`,
  `rl1_` cursor helpers), dual-projection evolution helpers, and tolerant CLI action contracts
  (`deployment-install-result/v1`, `local-check-cache-plan/v1`, `local-check-cache-receipt/v1`,
  `dev-stand-next-cache-plan/v1`, `dev-stand-next-cache-receipt/v1`, memory pause snapshots).
- `stitchdevkit/release/read-only`: `readNodeSnapshot`, `readNodeEvents`, `followNodeEvents`,
  `readTargetLog`, `readRouteLogs`, and `readReleaseHistoryPage` helpers built over `createNodeReadOnlyClient`.
