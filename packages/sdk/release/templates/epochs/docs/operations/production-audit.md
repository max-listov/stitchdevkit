---
title: Epoch audit
description: "The protocol an agent runs in full: reconciliation, the window, causes, comparison with the previous slice, the slice in the journal, tasks, the answer."
type: architecture
status: active
---

# Epoch audit

"Epoch audit", "production audit" and "slice" are the same thing. The protocol runs in full; a
slice leaves a record in the journal of the active epoch, not only an answer in the chat. The
rules of epochs are in [`../epochs/README.md`](../epochs/README.md).

## Boundaries

An audit **only reads**. It restarts nothing, cleans nothing, fixes nothing and does not touch
payments or customer flows. P0/P1 needs the owner's separate word for a fix or a release. The
journal, the tasks and the answer carry error classes and numbers, never log lines, personal data,
secrets or provider responses. A suspicion of personal data in the window is a reason to file a
task, not to paste a line into the slice.

## 1. Reference point

```bash
bun run epoch:check
```

Exit code 0 — the journal and the host say the same thing. A difference (exit code 1) — the audit
is **not run**: the difference is fixed first, and only then does the window start. No active epoch
(exit code 2) is a question for the owner, not a reason to open one yourself.

## 2. Window

```bash
bun run epoch:context
```

It prints the window from the previous slice (for the first one — from the start of the epoch)
until "now": the releases of the window, for every log source a table of normalised signatures
(`NEW` — first seen in the epoch; counts in the window and in the epoch), 5xx by route, process
restarts and resources, the project probe's metrics, and a "Not read" section. This is data;
`--json` gives the same for parsing.

A source's status is read, not skipped: `partial` means part of the window was not read (budget),
`unavailable` that the source was not read at all. "Not read" is not "clean" and is not zero. The
"Not read" section lists what the audit did not see; it goes into the slice as a boundary.

The slice timestamp is the `generatedAt` moment of this output.

## 3. Root causes

For every new signature, growth, 5xx route and restart:

1. Read the code and configuration that produce it; find the cause, not the symptom.
2. Check it against the releases of the window: a signature an hour after activation and one on its
   third day are different events.
3. Separate client noise (scanners, requests the client cancelled) from failures of the system.
4. Investigate by reading only. If it needs access the audit does not have, that is a boundary of
   the slice, not a reason to get around it.

## 4. Comparison with the previous slice

Read the previous slice of this epoch and say for every line: appeared, disappeared, grew, fell. A
historical incident is named together with what stopped it. The first slice writes "there is no
previous slice".

## 5. The slice

Append the slice to the end of the journal's Slices section by [`_template-slice.md`](../epochs/_template-slice.md):

- the heading strictly in the canonical form of `_template-slice.md`;
- two ages: of the epoch and of the current release;
- numbers compared with the previous slice;
- classification: current / historical / expected noise;
- findings with links to tasks;
- a one-line verdict.

A new release of the window is appended to the "Epoch releases" table.

## 6. Tasks and noise

- Every actionable finding gets a task in the project backlog, and its file is named in the slice
  (`→ <task>.md`).
- **Every signature got either a task or an "expected noise" record with its number and cause.**
  A silent signal does not stay silent; zero is a number and is written too.
- The escalation threshold for noise is growth, not an absolute: it is compared with the previous
  slice, scaled to the length of the window.
- "Nothing to file" is said out loud.

## 7. Check and answer

```bash
devkit-quality epochs .
```

The journal is read by the same parser that counts the due date; the links of the findings
resolve. Then the answer in the chat: the age of the epoch and of the release, the verdict, the
list of tasks, what stayed unread.

The separate command `epoch status` answers "how many days without new errors".
