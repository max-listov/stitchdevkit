---
title: Parking and waking a node's dev stands
description: How a node moves dev stands between the hot, idle, cold and pinned states in one operation, frees memory and disk, and publishes the state through resident read and runtime-owner.
type: architecture
status: active
created: 2026-11-23 21:38 +08:00
updated: 2026-12-07 23:15 +04:00
---

# Parking and waking a node's dev stands

A development node holds several stands at once; idle stands take memory,
open ports and gigabytes of recoverable directories (`node_modules`, `.next`, build caches).
The `dev-stands` subsystem moves a stand into the cold state and back in one operation through
a neighbouring node policy, without widening the strict schema of `apps-profile.json`.

## Files on the node

| File | Purpose |
|---|---|
| `dev-stands.json` (next to `apps-profile.json`) | The declaration of stands, their roles (`systemd`, `pm2`, `pidfile`), idle thresholds, `recoverablePaths`, the `permanent` and `autoPark` flags |
| `dev-stands/state.json` (in the node's `stateRoot`) | The last observed state, active holds (`pin`) and statistics of freed bytes; updated atomically under the node's state lock |

A separate policy file next to the profile keeps compatibility with the strict readers of
`apps-profile.json` in every project on the node.

## States and transitions

| State | Meaning |
|---|---|
| `hot` | The roles are running, or fresh activity in sources/ports is recorded within the threshold |
| `idle` | The roles are running, there has been no activity for longer than the threshold; a candidate for auto-parking |
| `cold` | All roles are stopped, the recoverable directories are cleared |
| `pinned` | A hold (`pin`) is active on the stand until `until`; auto-parking and a manual `park` without releasing the hold are forbidden |
| `unknown` | A role whose ownership is not proven, or an error reading sources, ports or measuring `recoverablePaths` (fail-closed: auto-parking does not touch the stand) |

Permanent stands (`permanent: true`) are never parked or cleared.

## When a role counts as the stand's own

Only a role whose ownership is proven can be stopped. Everything else is `unknown`: the stand is not
parked, no signal is sent to the process, no files are deleted.

| Role | `running` or `stopped` | `unknown` |
|---|---|---|
| `pidfile` | The process with the number from the PID file is the one recorded at start through the stand in `${pidFile}.instance.json`; or there is no process with that number | The process is alive, but there is no start record or it is about another number: the stand was not started through DevKit, and the number may have passed to someone else's process |
| `pm2` | The daemon lists a process with this name (a stopped one stays in the list as `stopped`) | The daemon does not list the process: the role lives under the PM2 of another account or was never set up |
| `systemd` | The unit is loaded (`LoadState=loaded`) | The unit is not loaded: a misspelled name answers `inactive` just like a stopped one |

The sweep from `ExecStartPost` runs as root and asks root's PM2. A role under the PM2 of another account
declares `pm2Home`; without it the role is `unknown`, not "stopped".

A `pidfile` role started by hand is not stopped by the stand, and the stand does not start a second copy next to it:
it is stopped the same way it was started, after which `wake` starts it through the stand and
writes the record.

## Process isolation and safe disk cleanup

- **Stopping `pidfile` roles:** `kill(-pgid)` is applied only after proof of the process group's
  isolation (`rawPgid === pid`, `pid > 1`, no foreign processes outside the `pid` tree).
  The protection against PID reuse checks `ProcessInstance` (`stitchkit/process`) through the neighbouring
  `${pidFile}.instance.json` before `SIGTERM`, while waiting and before `SIGKILL`.
- **Stopping `pm2` roles:** all instances of cluster mode are tracked with a `ProcessInstance` check,
  without waiting on a shared process group.
- **Starting `systemd` and `pm2` roles:** confirmed by the actual transition of the roles into `running`
  (`ActiveState=active` / all instances `online`) within `startTimeoutMs`.
- **Clearing `recoverablePaths`:** done through an anchored walk of segments (`O_DIRECTORY | O_NOFOLLOW`,
  no symlinks and no crossings between filesystems), a check that nothing is
  mounted in the tree, an atomic rename to `.devkit-parking-<uuid>` and the deletion that follows.
- **A mount inside the tree** is seen by two readings. The kernel's mount table (`/proc/self/mountinfo`) names
  a mount point whatever it is, including a bind mount of a directory of the same filesystem,
  which has the same device number. The entry's device number (`dev !== rootStat.dev`) works where
  the process has nowhere to read the table from. An unreadable table on Linux is a refusal.
- **Leftover `.devkit-parking-*`** after `SIGKILL` are ignored by the activity detector. They are removed by
  the next `park`, and for an already cold stand by `sweep`, under the stand's lock.
- **One operation per stand.** `park`, `wake`, `pin`, `unpin` and `extend` take one stand lock.
  A `pin` that arrives during parking waits for its end; if it does not get it, it receives the `stand-busy` refusal.

## Interfaces

- **Node CLI:** `node-dev-stand <list|park|wake|pin|unpin|sweep>` (also called from the Linux
  `stitchdevkit-apps-update.service` through `ExecStartPost=-<binRoot>/node-dev-stand sweep`, where
  `binRoot` is the directory of the node's installed commands).
- **Read-only reading:** the resident read socket exposes the `node-dev-stands-read` capability with
  pure DTOs from `stitchdevkit/release/read-only` (without loading `engine` and `fs`).
  One `readNodeDevStands` call shares a single `pm2 jlist` per PM2 daemon across all stands and
  roles and deduplicates source scans across stands sharing a `projectRoot`; the resident daemon
  also bounds multi-GB `reclaimableBytes` walks behind a TTL/singleflight cache while keeping
  anchored path safety, roles and pin state live on every read.
  A later version of the schema (`node-dev-stands-read/vN`, N ≥ 2 without leading zeros) is returned
  by the client as `status: 'unsupported-domain-version'` with `schema` and `result`. Any other tag —
  another domain, `v0`, `v01`, a space around it — is a broken answer: `malformed` with `path: 'result.schema'`.
- **The socket's refusal codes** speak about the socket file, not about the DevKit installation:

  | `failure.code` code | What is at the socket path | When this happens |
  |---|---|---|
  | `source-absent` | there is no file (`ENOENT`) | the resident is not installed; stopped regularly — `close()` on SIGTERM/SIGINT removes its socket; the window between stop and start during a restart |
  | `source-unavailable` | the file exists, the connection is not accepted or is dropped (`ECONNREFUSED`, `ECONNRESET`, end of stream without an answer) | the process was killed without cleanup (SIGKILL, OOM, a crash), the socket stayed |
  | `delivery-failed` | any other connection error, for example `EACCES` on a closed directory | the reader has no right to reach the socket |

  Whether DevKit is installed on the node is not decided by these codes: that is a separate fact of installation.
- **Host applications snapshot integration:** on Linux nodes whose `apps-profile.json` `adapters`
  include `'systemd'` (both hybrid `mode: 'pm2'` and `mode: 'systemd'`), managed `systemd` dev-stand
  roles from `dev-stands.json` and `[X-StitchDevKit-DevStand]` unit files are also projected into
  `host-apps-snapshot/v2` (`apps list` and `node-read.sock`) and `host-apps-presentation-asset-read`
  with anchored `.passport.json` identity and presentation, while keeping `node-dev-stands-read/v1`
  unchanged for park/wake/pin telemetry.
- **Remote hold:** runtime-owner accepts the operations `dev-stand-pin`, `dev-stand-unpin` and
  the read-only check of grants `dev-stand-pin-grants` (`effect: 'read'`, returns
  `{ schema: 'dev-stand-pin-grants/v1', targets }`) only under the dedicated narrow scope
  `dev-stand-pin` in `apps-profile.json`, without requiring `runtime-read` (granting the right to pin
  does not open `start`/`restart`/`cancel` from `runtime-control`). A right is one
  `callers` entry: its scopes over its `targets`. A caller that holds stands and controls one
  runtime is declared by two entries, and the scope of one does not reach the `targets` of the other.
- **A node without `dev-stand-pin-grants`.** The operation is added without raising `RUNTIME_OWNER_REVISION`:
  the node's door compares the revision literally and would refuse on a foreign revision in all operations at once.
  A node whose descriptor does not declare the operation refuses only that one: `400` with the reason
  `operation is not declared`. A caller without a grant receives `403`. The client tells them apart by
  `RuntimeOwnerRefusalError.status`.
