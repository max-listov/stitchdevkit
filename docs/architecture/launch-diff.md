---
title: Pre-release process launch diff
description: Read-only comparison of declared process launch fields against live systemd units or a legacy process snapshot before release.
type: architecture
status: active
created: 2026-12-09 18:21 +04:00
updated: 2026-12-09 18:21 +04:00
---

# Pre-release process launch diff

`devkit-release launch-diff` is a strictly read-only command that compares every process launch
definition implied by a project's release declaration against what is currently configured on the
target node — before any build, transfer, or cutover runs.

Because role presets and supervisor defaults live in StitchDevKit, upgrading the package or editing
a declaration can change how a process starts (launcher, arguments, working directory, stop
timeout, memory ceiling, restart policy, log sink, or static environment). `launch-diff` exposes
those exact field transitions (`now -> after`) ahead of deployment without mutating the node.

## Command surface and exit codes

```bash
devkit-release launch-diff [--json] [--local] [--legacy-dump <file.json>] [-e <env>]
```

Three outcomes are guaranteed to produce distinct exit codes:

| Outcome | Exit code | Meaning |
|---|---|---|
| `unchanged` | `0` | Every declared process matches the live definition on the node. |
| `changed` | `2` | At least one launch field differs, or a process will be added or removed. |
| `unknown` | `3` | The target node is unreachable, unbound, or at least one live unit could not be read. |

An `unknown` read is never folded into `unchanged` or `changed`. When a deployment has multiple
processes and one cannot be read, the overall verdict is `unknown` (`3`), while already-observed
process diffs remain visible in the report.

## Normalized fields (`LaunchDefinitionSchema`)

Each process is normalized to one strict contract (`packages/sdk/release/src/launch-diff/contract.ts`):

- `executable` and `args`: resolved launcher/binary plus release-relative entrypoint and arguments.
  Immutable release prefixes (`<runtimeRoot>/releases/<40-hex-sha>/` and `<runtimeRoot>/current/`)
  are normalized to release-relative POSIX paths so SHA-only turnover is never reported as launch
  drift.
- `cwd`: working directory normalized relative to the release root.
- `stopTimeoutMs`: stop boundary (`TimeoutStopSec`).
- `maxMemoryBytes`: hard cgroup memory limit in bytes (`MemoryMax`).
- `restartPolicy`: `restart` (`Restart`), `restartDelayMs` (`RestartSec`), `restartSteps`
  (`RestartSteps`), `restartMaxDelayMs` (`RestartMaxDelaySec`), `startLimitIntervalMs`
  (`StartLimitIntervalSec`), and `startLimitBurst` (`StartLimitBurst`).
- `logs`: log mode (`file`, `journal`, `mixed`, `unknown`), normalized state-relative file paths
  (`out`, `error`, `combined`), and `LogNamespace` when journal lifecycle management is enabled.
- `staticEnvironment`: declared static public `KEY=VALUE` pairs (`process.environment` and
  `process.statePathsEnv`). Per-release engine variables (`DEVKIT_RELEASE_*`) and node-issued
  runtime variables (`portEnv`, `stateRootEnv`, wire-service socket variables) are excluded from
  static drift checks.
- `environmentFile`: path of the declared project `EnvironmentFile` only.

## Read-only and secret-handling invariants

1. **Zero mutations on the node:** live systemd inspection runs only `systemctl show --no-pager`
   and `systemctl cat --no-pager` locally (`--local`) or over headless SSH through the single
   `targetSsh` builder (`packages/sdk/release/src/transports/target-ssh.ts`).
2. **No secret file reads:** `launch-diff` never opens, parses, or prints any file referenced by
   `EnvironmentFile` (or legacy `env_file`). Only the file path itself is compared when declared;
   secret values never appear in text output, `--json` output, or stderr.

## Legacy snapshot semantic mapping (`--legacy-dump`)

During migrations from legacy process managers to native `systemd`, `--legacy-dump <file.json>`
reads a neutral JSON snapshot (an array or `{ apps }` / `{ processes }` wrapper) and maps its
fields semantically onto the desired `systemd` launch definition:

| Legacy snapshot field | Normalized field | Systemd directive |
|---|---|---|
| `exec_interpreter`, `interpreter_args`, `script`, `args` | `executable`, `args` | `ExecStart` |
| `cwd` | `cwd` | `WorkingDirectory` |
| `kill_timeout` | `stopTimeoutMs` | `TimeoutStopSec` |
| `max_memory_restart` | `maxMemoryBytes` | `MemoryMax` |
| `autorestart` | `restartPolicy.restart` | `Restart` |
| `restart_delay`, `exp_backoff_restart_delay` | `restartPolicy.restartDelayMs` | `RestartSec` |
| `min_uptime` | `restartPolicy.startLimitIntervalMs` | `StartLimitIntervalSec` |
| `max_restarts` | `restartPolicy.startLimitBurst` | `StartLimitBurst` |
| `out_file`, `error_file`, `log_file` | `logs` | `StandardOutput` / `StandardError` / `LogNamespace` |
| `env` | `staticEnvironment` | `Environment` |

Each diff emitted against a legacy snapshot carries its `semanticMapping` pair in both human text
and `launch-diff-report/v1` JSON output.

## Programmatic API

All schemas, types, parsers, diffing, formatting, and evaluation helpers are exported from
`stitchdevkit/release`:

- `LaunchDefinitionSchema` / `LaunchDefinition`, `LaunchDiffReportSchema` / `LaunchDiffReport`,
  `LAUNCH_DIFF_EXIT_CODES`, `LAUNCH_DIFF_REPORT_SCHEMA`
- `extractDesiredLaunchDefinitions`, `parseSystemdLaunchDefinition`,
  `normalizeLegacyProcessLaunch`, `parseLegacyProcessDump`
- `diffLaunchDefinitions`, `formatLaunchDiffReport`, `evaluateLaunchDiff`, `runLaunchDiffCommand`

See [`release-engine.md`](./release-engine.md) and [`systemd-migration.md`](./systemd-migration.md)
for the surrounding release lifecycle and systemd migration workflow.
