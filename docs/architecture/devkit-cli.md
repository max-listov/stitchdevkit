---
title: Unified devkit CLI, releases, rollback, env and setup
description: Single devkit binary replacing the 12 legacy devkit-* commands, with devkit releases, argumentless devkit rollback, zero-echo devkit env, one-command devkit setup, immediate failed-role log tails, agent-safe output and published Zod output schemas in stitchdevkit/cli.
type: architecture
status: active
created: 2026-12-09 20:17 +04:00
updated: 2026-12-30 19:22 +04:00
---

# Unified `devkit` CLI

StitchDevKit ships a single CLI binary — `devkit` — in `packages/sdk/package.json` (`bin.devkit`). All former `devkit-*` commands live under `devkit <subcommand>` alongside project lifecycle commands (`setup`, `deploy`, `releases`, `rollback`, `env`, `bind`, `explain`, `check`, `launch-diff`) and node operations (`status`, `update`, `settings`, `queue`, `apps`, `apps-install`).

## Subcommands

- **Project lifecycle:** `setup`, `deploy`, `releases`, `rollback`, `env`, `bind`, `explain`, `check`, `launch-diff`, `release`
- **Local development & standalone processes:** `dev`, `process`, `run`, [`delivery`](./delivery-stages.md)
- **Repository quality & dependencies:** `doctor`, [`doc`](./document-media.md#cli-commands-devkit-doc), [`evidence`](./task-evidence.md#commands), `verify`, [`site`](./site-verification.md), [`installable`](./installable-release.md), `quality`, [`projects`](./passport.md#from-a-machine-to-all-its-projects), `vendored`, `artifact-gate`, `land`, `deps`, [`prisma`](./prisma-generation.md)
- **Node & consumer management:** `status`, `update`, `source`, `hold`, `resume`, `stand-pauses`, `settings`, `queue`, `release-history`, `apps`, `apps-install`, `local-check-cache-plan`, `local-check-cache-apply`, `dev-stand-next-cache-plan`, `dev-stand-next-cache-apply`, `consumer-update`, `gate-declaration`, `dependency-store`, `restore`, `hosted-archive`, `consumer-update-issuer`

When a standalone compiled `devkit` binary runs a project command (`setup`, `deploy`, `releases`, `rollback`, `bind`, `explain`, `check`, `launch-diff`, `release`, `env`) inside a checkout that pins its own `stitchdevkit` installation, it delegates to that project's `bin.devkit` so release bundling and checks execute against the project's pinned version.

`doctor`, `doc`, `quality`, `verify`, `land` and `installable` are the project's own too, so a rule or a correction that is new on the machine reaches a project with its update of `stitchdevkit`. When the project's DevKit is older than the machine's, a line on stderr names both versions before the command runs. `doc` came with 0.336.0: for a project with an older DevKit the machine answers.

## `devkit releases` and argumentless `devkit rollback`

- `devkit releases [--local] [--runtime-root <dir>] [-e <env>] [--json]` inspects active and retained releases (SHA, version, timestamps, status `active | retained | unsettled | interrupted`, `rollbackCapable`, and `previousRollbackSha`).
- `devkit rollback [sha] [--local] [--runtime-root <dir>] [-e <env>] [--json]` (and `devkit release rollback`) automatically selects `previousRollbackSha` when no SHA argument is passed. When no previous rollback-capable release exists, it refuses cleanly with a coded error (`rollback-no-previous-release` or `rollback-no-active-release`) and `Next: devkit releases` or `Next: devkit setup`. When the previous release is active and verified and only the removal of older ones stopped, a local rollback ends with `rollback-cleanup-incomplete`, not `rollback-failed`.

## Secret-safe `devkit env`

- `devkit env list [--file <path>] [--local] [--json]` lists key names only (`devkit-env-list/v1`).
- `devkit env set [KEY=VALUE ... | KEY --stdin | --stdin | --from-file <path>] [--file <path>] [--json]` writes atomically with exact mode `0600` (`devkit-env-set/v1`) and refuses symlinks or engine-reserved keys.
- `devkit env unset <KEY...> [--file <path>] [--json]` removes keys atomically while preserving mode `0600` (`devkit-env-unset/v1`).
- `devkit env diff [--file <path>] [--node-file <path>] [--local] [--json]` compares declared/local keys with the target node's keys (locally or read-only over SSH via `apps deployment-env-keys`) and reports only key names (`present`, `missingOnNode`, `extraOnNode`, `inSync`).

No `devkit env` subcommand ever prints secret values to stdout, stderr, or `--json`.

Every file and document `devkit env` reads is read by the application grammar, `readEnvFile` of
`stitchkit/env/file`. This covers `--file`, `--from-file`, stdin and the node's file. A line that
grammar refuses is named by its file and line, never by its text.

`set` writes each value in a form that grammar and systemd's `EnvironmentFile=` read alike:

- bare, for safe characters;
- single-quoted, otherwise;
- double-quoted, for a value holding `'` but neither `"` nor `\`.

It refuses a value no such form carries (`env-value-unrepresentable: KEY …`), and it reads back
every file it writes.

The names `list` and `diff` expect come from `env.variables` of the checkout's `project.json` when
there is one: the required names are the secrets, and the others are plain. Names the deployment
supplies itself are left out (`deploymentSuppliedEnvironmentNames`). Without `project.json` they
come from `environmentNames.required` and `app.env` as before.

## Single-command `devkit setup`

`devkit setup [--node <ssh-alias>] [--local] [--env-file <file>] [--dirty] [-e <env>] [--json]` executes the complete first release of a clean project checkout in these stages:

1. `bind` — binds the deployment environment to the target node when no binding exists yet.
2. `address` — only when a role leaves its certificate to the node (`tls.owner: 'node-issued'`): gives the names of the passport to the deployment with a certificate ([small-apps.md](small-apps.md#the-address)). A refusal says what to do, and `records` of the JSON answer holds the DNS records to add.
3. `first-host` — provisions runtime/state directories, bare repository, registries and the system accounts of the units idempotently, and says which names of the passport the node gives no route to.
4. `env` — installs `--env-file` atomically (`0600`) when given, on this machine or over SSH, initializes an empty `0600` file if no required secrets are declared, and fails fast naming missing secret keys (never values). With a `project.json` it does more:
   - it takes the required names from `env.variables`;
   - locally, it refuses a value without its declared shape, or an empty required value, by name (`setup-env-invalid`);
   - it refuses a name `environmentNames.required` asks for that the declaration does not declare (`setup-env-undeclared`).
5. `deploy` — runs target gates, builds, activates, and verifies the first release (repositories declaring `productRelease` must run `devkit verify --gate .` first).

`setup` waits in the node's queue like `deploy`: its last stage runs the same gates and the same build. A static
site whose checkout cannot be released is refused in stage `address` with `setup-project-not-ready`, before the
node is asked for a certificate.

A repeated `setup` whose commit changes nothing served ends with `succeeded`, the stage `deploy` `skipped` and
`activeSha` naming the release that stays; for a remote node it is `null`, because the node is not asked. With `--json` the
answer is all of standard output, and the lines of the stages go to standard error.

## Error guidance, failed-role log tails and agent-safe output

- Every CLI refusal prints an actionable `Next: devkit ...` command (`formatCliError`, `suggestNextCommand`).
- When release verification or a probe fails, the engine immediately captures bounded, secret-redacted tails (`failedRoleLogs`, up to 40 lines / 8 KiB per role) from the failing role's logs and surfaces them in stderr, the attempt receipt, and `ReleaseCommandResult.failure.failedRoleLogs`.
- `detectCliEnvironment` automatically detects active coding-agent sessions and non-interactive shells from an explicit runtime allowlist (`CI`, `CLAUDECODE`, `CLAUDE_CODE_ENTRYPOINT`, `CODEX_THREAD_ID`, `CODEX_SESSION_ID`, `CODEX_SANDBOX`, `CODEX_SANDBOX_NETWORK_DISABLED`, `CODEX_CI`, `CODEX_NON_INTERACTIVE`, `CODEX_TOOL_CALL_ID`, `CODEX_MANAGED_BY_{NPM,BUN,PNPM,VITE_PLUS}`, `ANTIGRAVITY_AGENT`, `ANTIGRAVITY_CONVERSATION_ID`, `ANTIGRAVITY_ROOT_CONVERSATION_ID`, `ANTIGRAVITY_TRAJECTORY_ID`, `AGY_CONVERSATION_ID`, `OPENCODE`, `OPENCODE_SESSION_ID`, `AI_AGENT`, `DEVKIT_NON_INTERACTIVE`, `NO_COLOR`, `TERM=dumb`, `!stdoutTty`). Static vendor, editor, or daemon configuration variables such as `CODEX_APP_SERVER_USE_LOCAL_DAEMON`, `CODEX_HOME`, or `ANTIGRAVITY_APP_DATA_DIR` are ignored so interactive human terminals keep TUI and ANSI color output. Under any active agent or non-interactive signal, CLI output contains zero ANSI escape sequences and skips all interactive prompts.

## What a command did, for the program that started it

A program that runs `devkit` for an agent may name a file in `STITCHKIT_STEPS`. Each command then adds
two lines of JSON to it, one as it starts and one as it ends, through `startCliStep` of `stitchkit/cli`,
which owns their format. Without the variable nothing is written, and with it the answer, stderr and the
exit code are the same.

- `run`, `run history`, `queue`, `release-history`, `quality stamp`, `quality check`, `quality backlog`, `preview add` and `process list` say what
  they did it to and with what result (`packages/sdk/release/src/cli/cli-step-specs.ts`). Other commands
  give their name, state and time.
- `task new`, `take`, `hold`, `done`, `freeze`, `tick`, `check` and `show` give the whole path of the task in `main`,
  after the move when it moved, and in `result` its title, the stage before and after, the items closed and how many
  are left. A refused one has the task too, when the command found it.
- `doc check` of one document gives its path in `main`. Of several it says how many were read, and lists those with
  something to fix. Like the checks below it ends as `succeeded` when it found something.
- A refused `task` or `doc check` says why in `reason`, in the words the command prints, and in `code`.
- `devkit run` gives its label, never the command after `--`: that line can hold a key.
- `quality check` and `quality backlog` that ran and found something end as `succeeded` with what they found, and exit
  with 1. `refused` is a command that did not do its work.
- Help, `--dry-run` and commands that follow or watch write nothing.

## Published Zod output schemas (`stitchdevkit/cli`)

Consumers and automation import published schemas directly from `stitchdevkit/cli`:

```ts
import {
  DEVKIT_SUBCOMMANDS,
  DevkitCliOutputSchemas,
  DevkitReleasesOutputSchema,
  DevkitRollbackOutputSchema,
  DevkitEnvOutputSchema,
  DevkitSetupOutputSchema,
  detectCliEnvironment,
} from 'stitchdevkit/cli';
```

`DevkitCliOutputSchemas` registers a Zod output schema for every subcommand in `DEVKIT_SUBCOMMANDS`.
