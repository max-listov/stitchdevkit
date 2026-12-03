---
title: Observation epochs
description: "How the project keeps continuous observation of production: a journal instead of tasks, two reference points, a comparison with the previous slice."
type: architecture
status: active
---

# Observation epochs

## Why a section of its own

Observation is not a task. A task ends; observation goes on. While audits are filed as tasks,
the same thing keeps happening: a task "run an audit" is filed, the audit is run, the task stays
open, and the next time a new one is filed. Several places describe one epoch, and some of them
are wrong.

An epoch is a **journal**: it grows, and it is not closed after its first record.

## What an epoch is

A continuous stretch of observation of one subject, with a start, a continuation and an end.
Inside an epoch releases ship, defects are found, tasks are filed and improvements land — the
epoch outlives all of it and is not reset.

The subject is named when the first epoch opens (`epoch open --subject <name>`) and is read from
the journals afterwards. It is a lowercase slug: `production`, `staging`.

## What an epoch is NOT

- **Not a task.** It has no acceptance and cannot be "done".
- **Not the report of a one-off investigation.** That lives in `docs/research/`.
- **Not a to-do list.** Findings go to the project backlog; the journal links to them.
- **Not a log archive.** The journal holds numbers and conclusions, not dumps or log lines.

## Layout

```
docs/epochs/
├── README.md                    the rules (this file)
├── _template-journal.md         the journal template: `epoch open` writes a new journal from it
├── _template-slice.md           the slice skeleton
└── <start-date>-<subject>.md    the journal of an epoch
```

**There is exactly one active epoch per subject.** It is found by `status: active` in the
journal header; a closed one gets `status: closed`. One journal is one file, and slices are
appended below: the main value of an epoch is comparing neighbouring slices, and slices spread
across files are just inconvenient enough to compare that nobody does it.

Files with a `_` prefix and `README.md` are not journals.

## Two reference points — both required

Every slice record names **two ages**:

- **the epoch age** — how long the observation has been continuous;
- **the age of the current release** — how long the code serving traffic now has been live.

Without the first you cannot say "it got better". Without the second you cannot say "the release
brought it": a signature that appeared an hour after activation and one living through its third
day are different events, even with the same count. `epoch status` prints both ages.

## The machine reference point — the only one

The project host keeps one reference point of the epoch (`epochId`, `startedAt`, `releaseSha`,
`auditNotBefore`, `cadence`, `scope`). The command that opens the epoch writes it — not a separate
step. `startedAt` is set by the host clock, not the agent machine's: the window is cut from the
host's logs.

**An audit starts with a reconciliation** of the active journal header with this point
(`epoch check`). If they differ, the audit is not run and the difference is fixed: a window counted
from the wrong date gives plausible numbers about the wrong period, and they cannot be told from
the right ones later.

## What an audit does

"Epoch audit", "production audit" and "slice" are the same thing. Every audit leaves a record in
the journal: a slice that exists only in a chat is, a week later, indistinguishable from one never
made.

The order (the full protocol is [`../operations/production-audit.md`](../operations/production-audit.md)):

1. `epoch check` — the journal and the host say the same thing.
2. `epoch context` — the window from the previous slice until now: releases, counts by signature,
   new signatures, 5xx by route, restarts, resources, the project's own metrics.
3. Find the root causes (read only).
4. **Compare with the previous slice of this epoch** — this is the main step and the reason the
   epoch exists.
5. Append the slice to the journal.
6. File a task for every actionable finding and name its file in the slice. An empty list is said
   too: "nothing to file" is an answer, and a missing line reads as "nobody looked".
7. Every signature got either a task or an "expected noise" record with its number and cause.
8. Answer in the chat.

The window of a slice runs **from the previous slice until now**, not from the start of the epoch:
otherwise every audit recounts old noise and dilutes the new with it.

## Slice format

The slice heading is **the only machine-read line of the journal**: the next slice falls due from
it. It has exactly one form, and neither its level, nor a word, nor the way the time is written
may depart from it:

```markdown
### Slice N — <short name>, `YYYY-MM-DDTHH:MM:SSZ`
```

The timestamp is ISO-8601 in UTC, in backticks. Numbers run 1, 2, 3 in the order written,
timestamps strictly increase and are not earlier than the start of the epoch. A "Slice" or "Audit"
heading that does not read in this form is a `devkit-quality epochs` error naming the
canonical form, not a silent fallback to the start of the epoch.

The rest of the slice body follows the skeleton [`_template-slice.md`](./_template-slice.md): a
header table, Numbers, Classification (current / historical / expected noise), Findings with links
`→ <task>.md`, Difference from the previous slice, Verdict. An empty slice is a record too: "nothing
changed in five days" is a result, and the next slice is compared with exactly that.

A finding names its task by file name (`2026-10-05-name.md`), or `owner/repo:file.md` for another
repository. `devkit-quality epochs` checks that a task of this repository exists in one of
the backlog stages.

## Lifecycle

### Start

On the owner's word "we start a new epoch":

1. Close the current journal: `status: closed` in the header, record the closing participant
   (`devkit-quality stamp --participant 'role=edited,event=close,...' docs/epochs/<journal>.md`),
   and add a `## Epoch summary` section — the summary of the **whole** epoch, not of its last
   window. Until the previous epoch is closed (and carries valid participant attribution when
   `rules.epochParticipantSince` is set), `epoch open` refuses.
2. Run `epoch open --participant 'role=authored,...'` (the project's first epoch —
   `epoch open --subject <name> --participant '...'`; `--cadence P<days>D` changes the cadence,
   `P5D` by default; `--project <key>` overrides the project key). The command writes the reference
   point (with `openedBy`) on the host, keeps the previous one under the name of the closed epoch
   and creates the journal from `_template-journal.md`. One epoch per subject and day.

Running `epoch open` again for the same epoch with the same fields moves nothing; with other fields
it refuses and names them: an open epoch does not change the point its window is counted from.

### Continue

Any number of slices and releases inside. **A release does not close the epoch**: it is appended
to the "Epoch releases" table (SHA, the activation moment in backticks — or `—` if it never
activated) and becomes the second reference point.

The slice cadence is declared in the header field `cadence` (`P5D` — every five days).
`auditNotBefore` is the floor under an early slice (two days from the start by default). The due
date is counted **from the last slice in the journal**, not from a timer: `epoch due` answers it
from the journal alone.

### Close

Only on the owner's word: `status: closed`, a closing participant entry (`event=close` via
`devkit-quality stamp --participant`), and a `## Epoch summary` section (`## Final record` is
accepted too). Each slice likewise records its conductor (`event=slice:<N>` via
`devkit-quality stamp --participant`).

### Logical boundary and physical reset

**By default a change of epoch is a logical boundary** (`scope: logical-boundary`): a new
`startedAt` is written, the logs stay on disk, and the window simply starts later. That gives a
clean slice and loses nothing.

**A physical reset is a separate destructive action** (`scope: project-logs`), only inside
`epoch open --reset`:

1. `epoch open --reset` prints the exact list of the project's files: live logs will be truncated
   (the inode is kept), rotations removed. Nothing changes.
2. The owner confirms exactly that list: `epoch open --reset --confirm <digest>`. If the list
   changed meanwhile, it refuses.
3. After the cleanup the processes and log writers are checked; the reference point is written only
   after those checks.

Never touched: journald, SSH/auth, the firewall, monitoring, the database, the PM2 daemon log,
other vhosts, user uploads. A reset needs the owner's separate permission in the current message;
neither "audit" nor "new epoch" implies it.

### Who remembers the due date

An optional alarm (`../operations/epoch-alarm/`): a daily timer asks
`devkit-quality epochs . --due` and on exit code `10` calls the project's notification
command. The alarm never runs an audit itself and never starts an LLM; silence is its only real
failure, so it reports exit code `2` (the journal cannot be read) as well.

## "A month without new errors"

`epoch status` prints the epoch age, the current release and its age, the number of slices, the
date of the last slice, the due date of the next one and **`days clean`** — how many days have
passed since the first appearance of the latest new signature at warn level or above (or 5xx).
With no such signature in the whole epoch it counts from the start of the epoch. If no log source
was read, `days clean` is `unknown`, not zero and not "clean": an unread log is not clean. That is
the answer to "a month clean already". Records older than `startedAt` are not counted under any
`scope`: under a logical boundary they stay on disk, but the window does not see them.

## Commands

| Command | What it does |
|---|---|
| `epoch status` | epoch and release age, slices, the next due date, `days clean` |
| `epoch check` | reconciles the journal header with the reference point on the host |
| `epoch context` | the window data for the agent (Markdown, `--json` — data) |
| `epoch open [--participant <fields>] [--project <key>] [--reset [--confirm <digest>]]` | closes the boundary, writes the point (`openedBy`) and the journal |
| `epoch due` | whether a slice is due (exit code 10 — due) |
| `epoch init` | lays these templates into the project |

They run through the project scripts `epoch:status`, `epoch:context`, `epoch:open`, `epoch:check`,
`epoch:due` (`bun scripts/release/runner.ts epoch <command>`, or `devkit-release epoch <command>`
for a project that keeps only its declaration). `devkit-quality epochs .` checks the
format of the journals.

## Epochs

The project's register of epochs is the table below; a row is added when an epoch opens, and its
state changes when it closes.

| epoch | subject | started | state |
|---|---|---|---|
| — | — | — | no epochs yet: `epoch open --subject <name>` |
