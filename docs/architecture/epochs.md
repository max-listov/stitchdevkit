---
title: Observation epochs — the journal and the DevKit commands
description: An epoch is a Markdown journal in the project repository plus one machine baseline on the host; DevKit supplies the epoch commands, the window gathered from logs, a safe reset of project logs and templates.
status: active
created: 2026-10-05 19:42 +07:00
updated: 2026-12-08 16:33 +04:00
type: architecture
---

# Observation epochs

An epoch is a continuous stretch of observation of one subject (for example, a project's
production): it has a beginning, slices, releases inside it and an end. An epoch **is kept by its
journal**, and DevKit supplies the commands for it, the window data gathered from logs, the format
check and the templates. The audit is carried out by an agent at the owner's request; DevKit does
not start it and does not call an LLM.

## Model

| What | Where | Who writes it |
|---|---|---|
| Epoch journal | `docs/epochs/<date>-<subject>.md` in the project repository | the agent, from the template; `epoch open` creates the file |
| Baseline | `<runtimeRoot>/state/runtime/epochs/active.json` on the host | `epoch open`, as root |
| Past baselines | `<runtimeRoot>/state/runtime/epochs/closed/<epochId with _ instead of />.json` | `epoch open` when the epoch changes |

Nothing else is stored: no receipts, no sample history, no evidence store of its own. The window
is computed from the host's logs on every `context`; the outcome lives in the journal.

**The journal.** A header (`status`, `epochId`, `startedAt`, `releaseSha`, `auditNotBefore`,
`cadence`, `scope`), the `epochReleases` section (a table `SHA | activated | summary`), slices under
a heading of a single form (the `slice` label; in the `en` vocabulary
``### Slice N — <name>, `YYYY-MM-DDTHH:MM:SSZ` ``), and, in a closed epoch, the `epochSummary`
section (`## Epoch summary`, or `## Final record`). There is one active epoch per subject. The
grammar is read by one parser in `stitchdevkit/primitives` (`parseEpochJournal`); its readers are
`epoch status|check|context|due`, `devkit-quality epochs` and `--due`.

**The heading words are the repository's vocabulary.** The parser takes them from the passport's
`rules.vocabulary` (keys `slice`, `audit`, `epochSummary`, `epochReleases`, see
`backlog-contract.md`, the markup vocabulary section): `parseEpochJournal(text, file, vocabulary)`
and `readEpochJournals(dir, vocabulary)` receive the vocabulary from the caller, and the parser
itself does no input or output. The canonical slice form in a refusal is built by
`canonicalSliceHeading(vocabulary)`. For a directory of journals in a repository that declares no
vocabulary, `devkit-quality epochs` and `--due` refuse with `vocabulary-undeclared`, giving
the exact declaration line. Journal lines are compared after NFC normalization.

**The baseline** is one per deployment on the host: the same `epochId`, `startedAt`, `releaseSha`,
`auditNotBefore`, `cadence`, `scope` (`epoch-baseline/v1`). `startedAt` is set by the host's clock
to the second — the logs are cut at the same time; the host derives `auditNotBefore` from it (two
days), so a retry does not depend on the clock. A write request names only what belongs to the
epoch (`epochId`, subject, `cadence`, `scope`, release); only the adoption of an epoch already
under way names `startedAt` and `auditNotBefore` in it. `scope`: `logical-boundary` (the boundary
was moved, the logs stayed) or `project-logs` (the project logs were physically reset). The
journal and the baseline are compared field by field (`epoch check`); a mismatch is an audit
refusal, because a window from the wrong date gives plausible numbers about the wrong period.

`epochId` is `<subject>/<YYYY-MM-DD>` by the host's date; one epoch per subject and day.

**Participant attribution.** Epoch journals reuse the shared append-only `participants` contract
(`participantSchema(policy)`) with an explicit `event` field (`open`, `slice:<N>`, `close`).
`epoch open --participant <fields>` records the opening participant in the host baseline
(`active.json` field `openedBy`, optional for compatibility with existing baselines) and writes
both the frontmatter `participants` entry and the `opened by` table row. `epoch init` localizes
the `_template-journal.md` and `_template-slice.md` headings and attribution labels
(`opened by`, `conducted by`, `closed by`) from `rules.vocabulary`. `devkit-quality stamp --participant`
appends slice (`event: slice:<N>`) and closing (`event: close`) entries with the owner timezone
clock, and `devkit-quality epochs` enforces opening, per-slice and closing attribution from
`rules.epochParticipantSince` in `.passport.json` while enforcing public/client privacy rules
against `address`, `title` and `project` leaks.

## Commands

One CLI, started from the project repository through the project's release runner
(`bun scripts/release/runner.ts epoch <command>` via `runReleaseProjectCommand`, or
`devkit-release epoch <command>` for a project that keeps only its declaration), reaches the host
over ssh to `node-epoch`.

The same subpath also supplies the parsing the CLI does on the host: `readEpochWindow` (the window
by source, with `EpochWindowLimits` limits, `DEFAULT_EPOCH_WINDOW_LIMITS` by default) and
`describeAppRecord` (one application record). A project that accepts the parser with a test of
its own imports them from here, not from files inside the package: their location is not part of
the contract.

| Command | Flags | What it does |
|---|---|---|
| `status` | `--json`, `--subject` | age of the epoch and of the current release, slices, when the next one is due, `daysClean`, mismatches with the host |
| `check` | `--json`, `--subject` | compares the journal with the host's baseline; 0 — they match, 1 — a mismatch |
| `context` | `--json`, `--subject` | the window `[last slice, now)` for the agent; on a mismatch, a refusal with code 1 |
| `due` | `--json`, `--subject` | whether a slice is due; a pure function of the journal and the clock, no host needed |
| `open` | `--subject`, `--cadence P<n>D`, `--reset`, `--confirm <digest>`, `--participant <fields>`, `--project <key>` | closes the epoch boundary, records optional `openedBy` in host baseline and `participants` in journal |
| `open --adopt` | `--subject` | adopts the active journal: writes the host baseline from its header, creates no journal |
| `init` | `--force` | puts the package's templates into the project; does not overwrite what exists without `--force` |

`epoch` exit codes: `0` done; `1` refusal (a mismatch, an unconfirmed reset, the node said "no",
an unreachable host); `2` the run is impossible (arguments, the journal cannot be read, no active
epoch, the previous one is not closed); `10` only from `due` — a slice is due. A flag that does not
belong to the command is code 2.

`open`:

1. the subject's previous epoch is closed (`status: closed` and the summary section), and when
   `rules.epochParticipantSince` applies it carries valid participant attribution including
   `event: close`, otherwise code 2;
2. the project's first epoch names the subject (`--subject`, a lowercase slug); after that it is
   taken from the journals; `--cadence` defaults to `P5D`;
3. the journal template `docs/epochs/_template-journal.md` is rendered and parsed **before** the
   first change: if the result is not an active journal without findings, it is a refusal;
4. with `--reset` — a preview, then the reset (below), then the project probe, then the baseline
   write (the probe, when declared, must succeed: otherwise the baseline is not written, code 1);
   without `--reset` — the baseline straight away (`scope: logical-boundary`, with `--reset` —
   `project-logs`);
5. the journal is written last, from the baseline the host returned (they share one `startedAt`),
   without overwriting an existing file.

**Retry.** A host that already holds a baseline of this subject without a journal (the journal was
not written, or the answer to the baseline write was lost) is completed, not replaced: `epochId`,
the release and the start are taken from that baseline, not from the host's clock now, the reset
is not repeated, and only the journal is written. So `open` completes on a rerun, even on the next
day. The match is checked by the epoch fields (`epochId`, subject, `cadence`, `scope`); a different
value is a refusal naming the fields. The release row in the completed journal carries `—` if the
served release has changed since.

**The baseline write is bound to the served release.** The node tells three kinds of
`baseline-write` apart by the fields the request already carries: a retry (an active baseline with
the same `epochId`: `unchanged` or a conflict by fields, the release is not compared), an adoption
(the request carries `startedAt`: the release is historical, the CLI checks its completeness
against the journal, and the node does not compare it with the current one) and a new opening
(neither). A new opening runs under the project's `.deploy.lock` (lock order: the deploy lock
first, then the epoch store lock): the release served now must equal the request's `releaseSha`,
otherwise the refusal is `epoch-serving-release-changed` with both SHAs and the baseline is not
written; a held deploy lock is an immediate `epoch-open-deploy-lock-held` refusal. After a reset
the CLI names such a refusal plainly: the logs were already reset at release `<sha>`, the epoch is
not recorded, and it has to be opened again with `epoch open` without `--reset`; the CLI does not
start a second reset by itself. Without a reset the advice is to repeat `epoch open`.

**Adoption (`open --adopt`).** A project that already has an active journal and no baseline on
the host continues the epoch rather than starting a new one: `epochId`, `startedAt`,
`releaseSha`, `auditNotBefore`, `cadence`, `scope` are taken from the journal header as they are,
the host does not reset `startedAt`, and the journal is neither created nor changed. The header's
`releaseSha` may be an abbreviation of the release served now (then the full one is taken) or a
full identifier; an abbreviation of another release is a refusal. Adopting the same journal again
changes nothing, an edit to the journal since then is a refusal naming the field; after adoption
`epoch check` agrees. The journal must be readable (a header with `scope`, `cadence`,
`auditNotBefore`): a journal in the old form is first brought to the epoch header by hand.

Journal template substitutions: `{{epochId}} {{subject}} {{date}} {{startedAt}} {{releaseSha}}
{{releaseActivatedAt}} {{auditNotBefore}} {{cadence}} {{scope}} {{previousEpochId}} {{openedBy}}`; any other
name is a refusal. `previousEpochId` and `openedBy` are `—` when absent.

Passing `--participant` to `epoch open` includes `openedBy` in the `baseline-write` request;
because `EpochOpenRequestSchema` on the node is strict, update `node-epoch` on the target host
to `0.294.0` or later (`devkit update`) before calling `epoch open --participant`. Older host
baselines (`active.json`) without `openedBy` remain readable without migration. `devkit-quality
stamp --participant ... docs/epochs/<journal>.md` appends slice (`event=slice:<N>`) or closing
(`event=close`) rows and stamps `updated:` in the owner's timezone.

## Data flow

```mermaid
flowchart LR
  A[agent] -->|epoch context / status / open| R[repo CLI: runReleaseProjectCommand epoch]
  R -->|reads| J[docs/epochs/*.md]
  R -->|ssh node-epoch op --json| N[node-epoch, root on the host]
  N --> B[(state/runtime/epochs/active.json)]
  N --> L[project logs: PM2, nginx, systemd files, extraLogs]
  N --> M[release manifest, node release journal, pm2 jlist]
  R -->|runs| P[scripts/epoch-probe.ts]
  R -->|Markdown or JSON| A
  A -->|slice, tasks| J
  Q[devkit-quality epochs] -->|reads| J
  T[alarm: timer] -->|epochs . --due| Q
```

`node-epoch` answers each call with one JSON document: a result or a typed refusal
(`node-epoch-refusal/v1` with a code from a closed list). Operations: `subject` (the release the
node serves, the moment of activation, the node's clock), `baseline-read`, `baseline-write`,
`window`, `reset-preview`, `reset-execute`. `baseline-read`, `window` (before and after scanning)
and the repository client verify `baseline.subject` against the requested deployment placement and
refuse any mismatch with `epoch-baseline-identity-mismatch`, naming both found and requested
placements. The request is flags (`--identity`, `--extras` and so
on; values that are not strings are passed as JSON), the host comes after `--`, and the answer is
checked against a schema on the repository side; an answer that does not match the operation is
`malformed-response`. Timeouts: 30 s, and 300 s for `window` and `reset-execute`; output is at
most 8 MiB.

## The window

The sources come from what DevKit already knows about the deployment, and they need no
declaration:

- the manifest's PM2 processes: out/error files; the paths are reported by PM2 itself
  (`pm2 jlist`), the combined log and its rotations are not read (they repeat stdout and stderr);
- the manifest's systemd targets with a file log under `<runtimeRoot>/state`; a target with a
  journald journal is `unavailable: journal-source`;
- nginx logs of routes with node-owned logging: the current files and the generations from the
  node registry;
- the project's `extraLogs` (the `epochs` field of its release project, below);
- the node release journal (which releases were activated in the window), the resources of the
  PM2 processes (a snapshot at the moment of the slice), the project's domain probe.

**Signature normalization.** A log record becomes a signature: URLs lose userinfo, query and
fragment; e-mail, bearer tokens and secrets (including a name with a `token`/`key`/… suffix, such
as `csrftoken`), uuids, times, IPs, long tokens, hex, quoted strings and numbers are replaced by
labels. In paths (bare and in URLs) only route words remain (`users`, `v2`, `server.js`); every
other segment — an id, a dotted name, a slug, a random string — becomes `<id>`, and the query is
cut everywhere; a 5xx route is built the same way, and a request target that is not in path form
(`*`, a scanner's absolute URL) gives no route. A short word of lowercase letters cannot be told
apart from a route word and remains (the user name `ivan` in `/users/ivan`). Names of people in
free text and anything else that has no form are not found by normalization: the only thing
against them is that the window does not read record fields outside its list. At most the first
2000 characters of the text are read (the cost of a call is bounded by a constant, not by the
line), the tail is cut to 160 characters, and the cut text is cleaned once more: the cut may
complete an address the whole line did not contain. The window's result is checked for leftover
addresses, e-mail, long tokens and data in routes; the check cannot reject text that
normalization itself produced, and what is found by going around it is a window refusal naming
the source and the kind, but not the match. The application's structured fields are read by a
closed list (time in milliseconds or seconds), and nothing else in the record is looked at; the
level of a plain text line is a word at its start, `level=…` or a capitalized word (`ERROR`,
`FATAL`, …) within the first 64 characters.

**Window bounds.** `epochStart ≤ windowFrom ≤ to`: `windowFrom` is the request's `from`, clamped
between the start of the epoch and "now"; records outside `[epochStart, to]` are not counted.
Files that have not changed since before the start of the epoch are skipped. Sources are read in
sequence, with a total budget of 120 s and, per source, 4 GiB of decompressed bytes, 4096
signatures, 500 lines in the report and 64 KiB per line; gz rotations are read. The time of the
nginx error log (no offset in the line) is converted by the host's IANA zone with its offset on the
date of the record itself; a record inside a repeated or skipped daylight-saving hour may end up an
hour off.

**Window sources.** A source is a declared origin: a manifest process, a systemd target, a node
route log, an `extraLogs` entry. It is present in the window even if none of its files could be
listed: then it has no files, the status `unavailable` and reasons (`no-files`, `not-listed`).

**Records without a time.** A standalone record takes only its own date. A neighbouring dated
record and the file's `mtime` do not prove the moment of the event; a record without a date stays
`untimestamped`. For warn and above, or 5xx, this is `untimestamped-severe-records`, an incomplete
source and an unknown `daysClean`, even if a dated INFO sits next to it. Stack continuation lines
(indented) are joined to the parent record in the same file and carry its time.

**Source status.** `complete` — every file was read and understood, there are no reasons (a source
whose files are all older than the epoch is also `complete`: there is nothing to count in it);
`partial` — not everything was read or understood, and the reasons are named: the budget, an
unreadable file, a file named in the declaration but not admitted or absent (`not-listed`), an
overflow of the signature table and three kinds of lost records. A record that could have held an
epoch event we did not see takes completeness away from the source, even if it is the only one:
`unparsed-records` (the line matched no known format — the nginx format is fixed, and a line not
understood may be a 5xx or an `[error]`), `oversized-lines` (a line longer than `maxLineBytes` is
dropped unread, its level unknown; the length limit and the bounded memory do not change) and
`untimestamped-severe-records` (a record of level warn and above, or a 5xx, whose time cannot be
determined). Noise does not take completeness away: a record below warn without a time is only
counted in `untimestamped`. The reasons carry a count in `detail` (`N of M records`,
`N line(s) over <maxLineBytes> bytes`); `epoch context` and `epoch status` print them together with
the detail. The reason codes are part of the `node-epoch-window/v1` answer, and the CLI parses them
by a closed list: a node and a CLI with different code sets give a parse refusal
(`malformed-response`) rather than a silently clean window, so the node and the CLI are updated as
a pair. `unavailable` — nothing could be read. What was not read stays in the document under its
own name and is not turned into zero. A resource that does not exist (a non-PM2 target, an
unavailable `pm2`) is `unavailable` with a reason, not zero.

**`daysClean`.** For a source: days from the last first appearance of a signature of level warn or
above (or an nginx 5xx) to the end of the window; if there is no such signature in the epoch, from
the start of the epoch; in tenths of a day. The number is given only for a source read in full and
understood (`complete`): for a `partial` or `unavailable` source it is `null`. The overall value is
the minimum over the declared sources; if even one is `null`, or there are no sources, it is
`null`, and `daysCleanUnknown` names which ones (`not read in full: nginx unavailable, app
partial`). Info does not count. A web source nobody declared (the project has no node route logs
and no nginx entries in `extraLogs`) does not enter the number and is listed under "Not read" as
`route-logging-not-node-owned`. `epoch status` and `context` print `days clean unknown (…)` and
each line not read in full, "not read: …", rather than one number.

The window document holds tables of signatures (`isNew`, counts in the window and over the epoch,
first and last time), 5xx by normalized routes, reading statistics, overflow, and a "Not read"
section.

**Domain probe.** An optional project script (`epochs.probe` of its release project) is run under
Bun from the project root and prints `{"metrics":[{"name","value","unit"}]}`: the name is a slug,
the unit is up to 16 characters, the value is a finite number, with at most 200 metrics, 64 KiB
and 60 s. Numbers only: nothing a user entered passes through this door. A failure is `failed`
with a reason (`probe-exit-N`, `probe-timeout`, …), and stderr is not read into the audit. The
probe receives the slice window in its environment: `EPOCH_WINDOW_FROM` and `EPOCH_WINDOW_TO`,
ISO-8601, the same `[from, to)` bounds over which `epoch context` reads the logs in the same call;
the window is requested from the node first, then the probe is run with its bounds. A probe that
does not read them works as before.

## Resetting project logs

Only inside `epoch open --reset`.

1. **Preview.** The node gathers the inventory (the same one the window is read from), shows each
   file (path, kind, action, size, owner), neighbouring files nobody declared (shown, not
   touched), blocked and unavailable sources, and computes a `digest`. Blocked files are a refusal
   with no confirmation command.
2. **Confirm.** `epoch open --reset --confirm <digest>`. Under the project's `.deploy.lock` (held by
   a release or by maintenance — an immediate `deploy-lock-held` refusal, there is no queue) and
   under the locks of the node-owned log registries the list is built again; any difference from
   the digest is an `inventory-drift` refusal before the first changed byte. The digest includes
   the file's identity and the action; the size of the current file is not included (it grows),
   the size of a rotation is. What cannot be proved about the processes ends with the same refusal
   before the first byte: `pm2-unavailable` (PM2 does not answer, or the log file of a PM2 target
   could not be listed) and `pm2-target-missing` (a manifest target has no usable row in PM2's
   answer). For each target the initial state of the process is recorded: `pm_id`, `pid`,
   `pm_uptime`, the restart count, the status. A missing initial record is a refusal, not a
   skipped check: without it, it cannot be proved after the reset that the process is the same.
   The node carries the codes as `epoch-reset-pm2-unavailable` and
   `epoch-reset-pm2-target-missing` in `node-epoch-refusal/v1`.
3. **Execution.** The current log is truncated in place (the inode is kept: writers hold a
   descriptor), rotations are removed, `read-only` files are not changed. A file is compared with
   the inventory (device, inode, one link) immediately before the change. After the first error
   the remaining files get `not-attempted`.
4. **Checks.** The inode of truncated files is kept, removed rotations are gone; the route log
   registries are restarted; nginx holds the current files and does not hold removed rotations;
   every PM2 process of the manifest is `online` and the same one it was (`pm_id`, `pid`,
   `pm_uptime` unchanged, no restarts added: a process replaced without the counter growing shows
   in `pm_uptime`); each target has a check of its own, `pm2:<name>`, which does not drop out of
   the list when the initial record is lost (`pm2-baseline-missing`) or PM2 is unavailable after
   the reset; after the reset the repository side runs the project probe, if one is declared. The
   result is `complete` only if every operation was carried out and every check passed, otherwise
   `partial` or `ambiguous`; an incomplete reset does not write the baseline (code 1). A check that
   itself broke after the files were already emptied does not exit with an error but gives
   `ambiguous` with the `post-checks` check and the known state of the files. Any check that fails
   after the files were changed gives `ambiguous`: the report says that the files may have been
   cleared and names the check that failed.
5. **Unknown outcome.** If the answer to `reset-execute` is lost (a timeout, a dropped ssh
   connection, no answer from the node), the files may have been reset partly or entirely. The
   operator is told this plainly (`the outcome of the reset is unknown`) and sent to a new preview:
   `epoch open --reset` without `--confirm`. The same digest is not repeated — the list of files is
   already different, and the node would refuse with `inventory-drift`. A `partial`/`ambiguous`
   report ends with the same advice.

**Which files are included.** Only those listed in the inventory: the logs of the manifest's PM2
processes (out, error and combined — truncated; pm2-logrotate rotations
`<stem>__<date><ext>[.gz]`, where the date is `YYYY-MM-DD` with an optional time — removed if their
owner is the same, otherwise only read), the file logs of systemd targets under `state`, the
generations of node-owned route logs by the node registry (the current one is truncated, a closed
one is removed), `extraLogs` files. No file is found by a glob: a name is on the list because the
manifest, the registry or the declaration named it, and a rotation is on it because an exact
naming rule over the same directory assigned it to the file.

**Allowed roots (allow-list).** Any file the reset may truncate or remove must lie in a root
computed from the subject itself — otherwise it is `blocked` and the reset refuses as a whole:

| File source | Root |
|---|---|
| manifest PM2 rows, systemd file logs | `<runtimeRoot>/state/` — a path `pm2 jlist` named means nothing until it lies here |
| node route log generations | the directory of the current route log file (from the node's declaration; the node registry names the generations) |
| `extraLogs` of kind `app` | `<runtimeRoot>/state/` |
| `extraLogs` of kind `nginx-access`/`nginx-error` | `<runtimeRoot>/state/`, or `/var/log/nginx/` for a file whose name holds the domain of the project's route as a whole token (not glued to other characters of the name) — a file of another vhost, `access.log` and `error.log` do not pass (`foreign-vhost-log`) |

Inside `state` the project keeps its own data too; which file there is a log is said by the
declaration, and the operator confirms each path in the preview. The domain token is a match of
the name, not a right: the file `<domain>.com.access.log` passes for the domain `<domain>`; a
project whose log names are different gets a refusal with the reason and declares a path under
`state`.

**Guard on every file:** a canonical absolute path, the "never touch" list and the epoch store
(everything under `<runtimeRoot>/state/runtime/epochs/`, that is, the baseline and the locks), an
allowed root, a real parent directory, a regular file, not a symlink, one hard link. A violator
goes into `blocked` with a reason rather than being skipped silently.

**Never touched** (the second guard behind the allow-list): journald journals
(`/var/log/journal`, `/run/log/journal`), the audit (`/var/log/audit`), PostgreSQL, monitoring
(any caller-supplied `protectedPrefixes`), auth/SSH (`auth.log`, `btmp`, `wtmp`, `lastlog`,
`faillog`), `fail2ban.log`, `mail.log`/`mail.err`, `kern.log`, `syslog`, `ufw.log` with their
rotations, nginx's shared `access.log`/`error.log`, the PM2 daemon log and its rotations, the
node's shared security access file, the epoch store. The rule lives in code and is held by tests.

**`extraLogs`.** A project whose nginx logs do not belong to the node declares the exact files in
the `epochs.extraLogs` field of its release project: `{ id, kind: 'app' | 'nginx-access' |
'nginx-error', path, rotations?: boolean }`. The path is absolute, without globs.
`rotations: true` adds neighbours in the same directory by two exact rules:
`<basename>.<anything>` and `<stem>__<date><ext>[.gz]`. Such files take part both in the window
and in the reset, under the same guards and roots from the table; a declared file the guard did
not admit is visible in `blocked`, and the source of its `id` in the window is `partial`.

**Per-commit logs** (`perCommit: true`). A project's own release step may start a process for
each commit and name its logs after that commit, for example `backend-candidate-<sha>-out.log`:
they cannot be declared by an exact path. The file name of such a declaration holds `{commit}`
once, the directory never, and `rotations` is not allowed. Every file of the same directory with
7–40 lowercase hex digits in place of `{commit}` is one log generation: kind
`extra-commit-generation`, reset action `remove`, the same guards and roots. The generations of
different commits are one window source with the declaration's `id`. If there are no files yet,
the source still exists, with the reason `no-commit-generation`. The names are known to whoever
produces them, so the project declares them: for example `<stem>-candidate-<sha8>`, produced by its
zero-downtime script. The node reads the field, so a declaration with it needs a node on 0.204.0 or
later; an older node refuses the request.

**Residual risk.** Removing a rotation goes by path after the inode check: a directory inside
`state` belongs to the application user, and replacing the parent between the check and `unlink`
is possible in principle (Node has no `unlinkat`); truncation has no such window (it opens with
`O_NOFOLLOW`, `O_NONBLOCK` and compares the inode through the descriptor).

## Permission model

`node-epoch` is a node command that runs only as root (otherwise `epoch-requires-root`): it
changes root-owned state (the baseline, the project logs). The repository side calls it over ssh
in `BatchMode`, through DevKit's ssh builder (no forwarding, DevKit's own connection master, the
declaration's `sshAgent`), and the connection to the host is the node alias of the deployment binding (`devkit-release bind`);
nothing resident is started, and there is no separate writer service. The command is part of the
node multicall and of `NODE_COMMANDS`; it is **not** part of the remote readers' read-allowlist.
It appeared with `NodeSurface` minor 4: an older node does not have the command, and the
repository side reports `epoch-remote-node-unreachable`.

The transport is replaced through the internal `transport` parameter of `epochs/repo-cli.ts`; tests supply a
transport that executes the node operations in the same process through the same request and
answer shapes (to JSON and back).

## What does not exist, and why

- A root writer service, an executor, sampling units, a sealed binding: reads and the reset go
  through a node command over ssh; a separate privileged service is an extra permission boundary.
- Fencing, a correction protocol, immutable receipts: Git supplies the history and the
  corrections, and a new fact is a new journal entry.
- An automatic audit and an LLM: the agent writes the slice; the alarm only reminds.
- An evidence store of its own, a sample history: the window is computed from the logs, and the
  outcome lies in the journal.
- An availability projection: its history is kept by an external availability observer.

## Connecting a project

1. `epoch init` — templates into the project (`docs/epochs/*`, `docs/operations/production-audit.md`,
   `docs/operations/epoch-alarm/*`, `scripts/epoch-probe.ts`).
   The shipped base templates are English (`### Slice N`, `## Epoch releases`, `## Epoch summary`,
   `opened by` / `conducted by` / `closed by`); when `.passport.json` declares a non-English
   `rules.vocabulary` (such as `ru`), `epoch init` localizes `_template-journal.md` and
   `_template-slice.md` headings and attribution labels from that vocabulary automatically.
   A missing `.passport.json` falls back to English templates; an unreadable or invalid
   `.passport.json` is refused.
2. The release project declares `epochs` (an optional field): `extraLogs` — logs the node does not
   own, and `probe` — the path to the script with the project's numbers. The `epoch` command of the
   project's release runner reads it from that declaration: `bun scripts/release/runner.ts epoch
   <command>` for a project with its own runner file, `devkit-release epoch <command>` for one that
   keeps only its declaration. There is no second entry file.
3. `package.json` scripts: `epoch:status`, `epoch:context`, `epoch:open`, `epoch:check`,
   `epoch:due` (the runner's `epoch <command>`, as above). `init` prints them for the layout it
   finds and does not edit the
   project's `package.json`: the file belongs to the project, and only the project knows where its
   scripts go in it. The journal format check is connected to the project's `lint` with the line
   `devkit-quality epochs .`.
4. Domain probe: replace the example in `scripts/epoch-probe.ts` with the project's queries (read
   only and aggregates) or do not declare `epochs.probe`.
5. Node: `devkit update` to surface minor 4. The first epoch is `epoch open --subject <name>`; a
   project that already has an active journal uses `epoch open --adopt` (a journal in the old form
   first gets the epoch header: `scope`, `cadence`, `auditNotBefore`).
6. Alarm (optional): `docs/operations/epoch-alarm/` — a oneshot unit and a daily timer;
   `devkit-quality epochs . --due` decides (`0` not due, `10` due, `2` the journal cannot be
   read), and the project's command notifies (`EPOCH_NOTIFY_COMMAND`); a delivered reminder is the
   unit's success, while an undelivered one or an unreadable journal turns it red. systemd has its
   own `PATH`: the directories of `bun` and of the notification command are given in the unit
   explicitly.

The journal format is checked by `devkit-quality epochs [root]` (`--epochs-dir`,
`--backlog-roots`) together with the backlog: the slice heading, the header with its required
fields, the numbers and order of slices, the release table, and that the tasks named in the slices
of the active journal exist (references to another repository are counted but not resolved; a
dated name that exists as a document under `docs` is not counted as a missing task). A heading
counts as a slice or an audit only if it is numbered (in the `en` vocabulary, `## Audit 2 — …`;
`## Audit protocol` is an ordinary heading). A slice without a readable stamp is an error giving
the canonical form, not a fallback to the start of the epoch: "not read" is not turned into a
plausible number. A closed journal is history: the header and the summary section are checked.

## Boundaries

- journald and docker are not read: a target with a journald journal is
  `unavailable: journal-source`, a docker target is `docker-resources-not-read`; systemd resources
  are not read (`systemd-resources-not-read`).
- nginx enters the window and the reset only if the route logs belong to the node or are declared
  in `extraLogs`; otherwise the `nginx` source is named unavailable (`route-logging-not-node-owned`)
  and does not enter `daysClean`.
- The node release journal is bounded: a window longer than its coverage marks a gap (`gap`), and
  the releases of the first weeks remain only in the epoch journal.
- Resources are a snapshot at the moment of `context`; there is no history.
- The time of the nginx error log is converted by the host's zone with its offset on the date of
  the record; a daylight-saving transition hour may shift a record by an hour.
- Signature normalization works by form (address, token, path): it does not find a person's name
  in free text.
- What the journal holds against a slice (every signature gets a task or a noise entry) is not
  checked by the journal format: the parser knows the headings and the header, not the analysis of
  findings.
- The narrow path is proved by tests with a prepared node and a transport in the same process; an
  end-to-end run over real ssh on a real host is not confirmed by this documentation.

## Module map

`packages/sdk/release/src/epochs/`:

| Module | Role |
|---|---|
| `repo-cli.ts`, `cli-error.ts`, `index.ts` | argument parsing, commands, exit codes (invoked via `runReleaseProjectCommand epoch`); public window and journal readers in `stitchdevkit/release/epochs` |
| `open.ts`, `adopt.ts`, `journal-template.ts`, `journals.ts` | `epoch open` and `open --adopt`, template substitutions, reading journals and comparing with the baseline |
| `status.ts`, `context.ts`, `context-markdown.ts`, `probe.ts` | status/due, the window document for the agent, the domain probe |
| `init.ts` | laying out the package's templates |
| `remote.ts`, `node-contract.ts` | ssh transport, typed client, request and answer schemas; running past the deadline or the output limit arrives as `CommandBoundError` from `stitchdevkit` |
| `node-cli.ts`, `node-ops.ts` | the node command `node-epoch`, six operations |
| `baseline-contract.ts`, `baseline-store.ts` | schemas of the baseline, the inventory, the reset; storage of the baseline |
| `subject.ts`, `resources.ts` | deployment → manifest, release, targets; release journal; PM2 resources |
| `log-files.ts`, `log-file-safety.ts` | the single file inventory, the guard and "never touch" |
| `reset.ts`, `reset-checks.ts`, `reset-host.ts`, `reset-refusal.ts`, `reset-report.ts` | preview/digest/execute, process and file checks, refusals before the first byte, report text |
| `open-baseline.ts`, `open-refusal.ts` | the baseline write on the node: retry, adoption, new opening under the deploy lock; its refusals |
| `window.ts`, `window-contract.ts`, `window-sources.ts` | the window, the result format, sources from the inventory |
| `source-scan.ts`, `log-reader.ts`, `signature-table.ts` | reading a source, budgets, the signature table |
| `signature.ts`, `app-line.ts`, `nginx-line.ts`, `nginx-time.ts` | normalization, parsing application and nginx records, error log time by zone |

The journal parser and the due computation (one `due` answer for the command and the alarm) are
`packages/sdk/src/epoch-journal*.ts`; the format check, participant attribution check and `--due` are
`packages/sdk/quality/src/epoch-conformance.ts`, `epoch-participants.ts` and `epoch-due.ts`; the templates are
`packages/sdk/release/templates/epochs/`.
