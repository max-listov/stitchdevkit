---
title: Node observation contract
description: Unified multi-section node snapshot, segmented event stream, stateless journald target logs, dual-projection evolution rules, and local read socket permissions.
type: architecture
status: active
created: 2026-12-09
updated: 2026-12-11 17:52 +04:00
---

# Node Observation Contract

A single, versioned read contract for external fleet observers reading a node over the local Unix
socket (`/run/stitchdevkit/node-read.sock`) or the StitchWire observation service
(`stitchdevkit.node-observation`).

## Three operations and versioned capabilities

1. **`node-snapshot-read` (`node-snapshot/v1`)** — multi-section state snapshot across ten
   independent sections (`node`, `apps`, `releases`, `runs`, `memory`, `gate`, `stands`,
   `trafficSwitch`, `scheduled`, `units`).
2. **`node-events-read` (`node-event-page/v1`, `node-event/v1`)** — segmented on-disk event stream
   (`ne1_<epoch>_<sequence>`) with long polling (`waitMs <= 25_000`) and reference pointers (`ref`)
   to detailed read operations (`host-app-failure-read`, `node-release-observation-read`,
   `node-release-receipt-read`, `node-release-log-read`, `node-target-log-read`).
3. **`node-target-log-read` (`node-target-log-page/v1`)** — journald log reader for declared DevKit
   targets using stateless cursors (`tl1_<base64url>`), byte budgets (`maxBytes <= 1 MiB`), and
   `not-found` refusal for undeclared host units.
4. **Capabilities** — `node.capabilities` lists versioned `{ id, version }` pairs so observers check
   explicit capability declarations instead of inferring support from package versions or error
   strings.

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
- Unknown top-level request fields on `node-snapshot-read`, `node-events-read`, and
  `node-target-log-read` are stripped and echoed back in `ignoredFields: string[]`.
- Adding a new operation to `stitchdevkit.node-observation` does not bump
  `NODE_OBSERVATION_REVISION` (`'4'`); only breaking changes to an existing operation bump the
  service revision.

## Section isolation, revisions, and list+watch ordering

- Each section of `node-snapshot/v1` is wrapped in a `SectionEnvelope` with closed status
  `ok | unchanged | unavailable | not-applicable | unsupported` and `majors: { served, supported, retiring }`.
- Section providers execute in isolated error boundaries: a corrupt policy file (for example
  `run-envelope.json`) degrades only the affected section to `unavailable` while sibling sections
  return `ok`.
- When `accept` omits a section, the node serves the oldest supported major (`1`).
- Passing previously observed section SHA-256 digests in `known` yields `status: 'unchanged'`
  without resending section payloads. Passing `acceptGzip: true` wraps the snapshot in
  `node-snapshot-gzip/v1`.
- `eventCursor` is captured **before** assembling sections so an observer following
  `node-events-read` from `snapshot.eventCursor` gets at-least-once delivery and reconciles
  idempotently by `sectionRevision`.

## Event stream and long-poll admission

- Events live under `<stateRoot>/node-events/` in 4 MiB JSONL segments bounded by 7 days and 64 MiB
  total retention, with a random 64-bit `epoch` in `meta.json` and persisted source `watermarks.json`.
- Cursors that fall behind retention return `status: 'gap'` with `reason: 'retention'`; a wiped or
  reinitialized journal directory returns `reason: 'epoch-changed'`; malformed segments return
  `reason: 'journal-corrupt'`.
- Long-polling requests (`waitMs > 0`) use a dedicated waiter pool (`MAX_WAITING_READ_REQUESTS = 4`)
  separate from unary concurrency (`MAX_CONCURRENT_REQUESTS = 8`). Excess waiters have `waitMs`
  clamped to `0` and answer immediately so unary `node-snapshot-read` calls are never blocked.

## Metric availability evidence

When cgroup metrics (such as `IOReadBytes`, `IOWriteBytes`, or run scope `CPUUsageNSec` /
`MemoryCurrent`) are unavailable because accounting is disabled or a scope exited, the node emits
`null` alongside `metricEvidence: { status: 'unavailable', reason }` and never substitutes `0`.

## Socket access and peer audit

- On Linux hosts, installation ensures system group `stitchdevkit-read`.
- The resident service runs as `root:root` so StitchWire owner sockets (`node-observation.sock`,
  `runtime-owner.sock`, `consumer-update-authority.sock`) live inside the isolated `0700 root:root`
  directory `/run/stitchdevkit/wire/`, while the read-only local socket (`node-read.sock`) is
  atomically linked with `0660 root:stitchdevkit-read` inside `0750` `/run/stitchdevkit`.
- On Linux under Bun, local socket connections inspect kernel `SO_PEERCRED` (`uid`, `gid`, `pid`)
  and record `callerUid` in `resident-node-read-audit/v1`.

## Public consumer entrypoints

- `stitchdevkit/release/contracts` (browser-safe, `zod` only): tolerant reader schemas and types
  for all snapshot sections, events, target logs, cursor helpers, dual-projection evolution helpers,
  and tolerant CLI action contracts (`deployment-install-result/v1`, `local-check-cache-plan/v1`,
  `local-check-cache-receipt/v1`, memory pause snapshots).
- `stitchdevkit/release/read-only`: `readNodeSnapshot`, `readNodeEvents`, `followNodeEvents`, and
  `readTargetLog` helpers built over `createNodeReadOnlyClient`.
