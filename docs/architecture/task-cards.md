---
title: Task cards
description: One function that turns the text of a task into a card, a reader that takes the cards of a repository from its folder, the command that moves a task, and the rules for who does a task and what still holds it
type: architecture
status: active
created: 2026-12-24 17:58 +04:00
updated: 2027-01-01 02:51 +04:00
participants:
  - role: authored
    harness: Claude Code
    model: Opus 5.6
    at: 2026-12-24 17:58 +04:00
  - role: edited
    harness: Claude Code
    model: Opus 5.6
    at: 2026-12-28 21:10 +04:00
---

# Task cards

A board, a hub and a daemon that show the tasks of a repository read them through the same functions
as the backlog check, so the shape of a task changes in one place.

| Function | Import from | What it does |
|---|---|---|
| `readTaskCard({ file, text, vocabulary })` | `stitchdevkit/quality/backlog/browser` | the card of one task from its text and path; opens nothing |
| `taskExecutor(card.participants)` | `stitchdevkit/quality/backlog/browser` | the session that does the task, or `null` |
| `taskWaits(card, world)` | `stitchdevkit/quality/backlog/browser` | what the task waits for, and whether each wait still holds |
| `createTaskCardReader(options).read(root, wanted)` | `stitchdevkit/quality/backlog` | the cards of a repository, remembered by file |

`stitchdevkit/quality/backlog` exports the first three as well, for a program that has files.

```ts
import { createTaskCardReader, taskExecutor } from 'stitchdevkit/quality/backlog';

const tasks = createTaskCardReader();
const { cards, unreadable, passportError } = await tasks.read('/work/example', {
  stages: ['in-progress', 'planned'],
});
for (const card of cards) console.log(card.title, taskExecutor(card.participants)?.session);
```

## The card

`TaskCardSchema` names every field. A scalar nobody wrote is `null`, and a list nobody wrote is empty.
Moments stay as they are written. `header` holds the whole header as YAML reads it, for the fields a
project declares for itself.

An open task has `title` and `description`
([backlog-contract.md](backlog-contract.md#what-every-task-carries)). A closed one keeps what it was
written with, so a board shows `impact` and `because` where a card has them.

The text is never refused. What cannot be read is on the card:

| Damage | Where it is |
|---|---|
| the header is absent, is never closed or is not valid YAML | `errors`, with `field: null`, the line in the file and `reason` `header-absent`, `header-unclosed` or `header-invalid` |
| a field holds something else than it should | `errors`, `field-invalid`, with the field |
| a sentence YAML cut at ` #`, where a comment begins (`title`, `description`, `because`, `impact`, `defrost`) | `errors`, `text-cut`, with the field; the value ends at the cut |
| a word outside the vocabulary | `categoryError`, `priorityError`; a known older word is read as the one it stands for |
| `related`, `waiting-on`, `release-requirements` | `relationIssues`, `waitingOnErrors`, `releaseRequirementIssues`, with positions inside the header |

Damage stays in its field. YAML reads on after an error, and a colon in a description would take the
fields below it as a part of that description; a damaged header is therefore read field by field, and a
value that is not YAML becomes the text written there (`mendTaskHeader`).

The header nearly every task has (one field per line, lists of words, lists of short records) is read
without a YAML parser, which takes most of the time of a card. That reader refuses whatever YAML could
read in a second way and then YAML reads the whole header, so the answer is the same.

`stage` comes from the directory, never from `status`. A draft in `outbox/<recipient>/` has
`outboxRecipient` and no stage, and a file outside every stage has neither.

### Progress

`progress` counts boxes in three lists: `plan`, `acceptance` and `other`. A box belongs to the plan or to
the acceptance when the `##` heading above it is exactly that word of the vocabulary; `Implementation
plan` or `Acceptance (draft)` is another heading, and its boxes are in `other`. The three together hold
every box of the body. A box indented under another one is a step of it and is not counted.

The words are the passport's (`rules.vocabulary`, [backlog-contract.md](backlog-contract.md)). Where it
declares none, `progress` is `null`, because no list can be told from another. A program that knows what
its repositories are written in gives the reader that vocabulary, `createTaskCardReader({ vocabulary: 'en' })`,
and a declared one still wins.

## Who does the task

The newest `implemented` or `led` row of `participants`. `authored`, `edited`, `validated` and
`handed-over` do not make an executor. The answer is `null` when that newest row is a person or carries
no address: an older session does not answer for work that has left it. `address` is as written, and
`session` is it without the marker of a subagent. Two sessions are compared by `sessionKeyOf`, because one
session may be written under two names with one permanent id. The limit of tasks in progress
(`maxInProgressPerAddress`) counts by the same function.

## What still holds the task

`taskWaits` reads seven fields of a card (`TaskWaitSubject`), so a catalogue that keeps tasks in a shape of
its own passes only those. What a card cannot know comes from the caller: `now`, `taskOf(ref)` and
`publicationOf(requirement)`. Each wait has a `state` and the `reason` for it.

| State | When |
|---|---|
| `holds` | the task before it is open or frozen, or what it requires is not published; an entry of `waiting-on`; a run of `checked-by` that has not answered |
| `released` | the task before it is closed, and everything required is published; an event whose `until` has passed |
| `unknown` | the task before it was not found, the reference names no task, the publication is not known, or the entry cannot be read |

`publicationOf` is answered from the release history
([task-result-publication.md](./task-result-publication.md#answered-by-the-release-history)).

A term on a person or a session is a wish, so it releases nothing. A date in `until` lasts through that
day in UTC. A task in `done` or `icebox` waits for nothing.

## Moving a task

`devkit task` changes the folder of a task, its `status`, dates, journal and items together, or nothing:

| Command | What it does | Refused when |
|---|---|---|
| `new <name> --title … --description … --category … --priority …` | writes a dated and signed task into `inbox`, its text from `--text <file>` or `--text -` | the backlog check would refuse the text |
| `take <task>` | → `in-progress`; its `waiting-on` goes, and so do `defrost` and `because` of a frozen task | another session does it (`--take-over` when that one gave it up) |
| `hold <task> --for <who>:<what>` or `--after <task>` | → `planned`, with the reason in `waiting-on` or `depends-on` | no reason is given |
| `done <task>` | → `done`, with `completed`; its `waiting-on` and `checked-by` go | an item or a step under it is open, in any section; or the backlog check would refuse the closed text. Each is named |
| `written <task> [<item> <how>]…` | → `done` with nothing ticked: its open acceptance goes word for word into the [common list](#one-list-of-checks-for-a-batch) | an item of the plan is open, or nobody said what proves an item. Neither file changes then |
| `freeze <task> --reason … --until …` | → `icebox`, with `because` and `defrost` | one of the two is missing |
| `check <task> --run <label>` | leaves it in `in-progress` and writes `checked-by`: its code is written and waits for that run | the task is not in work, or a named item is closed |
| `settle`, `delivered` | the result of ended runs, and what is installed: the two sections below | |
| `tick <task> <item> <evidence> …` | closes items and writes the evidence under each | the item is not open, or its evidence is a placeholder |
| `show <task>`, `list [--all]` | the items with their names (`p1`, `a2`, and `o3` for one outside the two lists); the open tasks of this session, or of everybody | |

A task is named by its file name, a part of it that one task has, or its path, and is looked for in every checkout
of the project the command runs in. A new one goes to the private working checkout where the project has one.

- **Who signs** comes from the session. What it does not say is given with `--as`; a session that says nothing is
  refused, and an unknown model is written as unknown.
- **The journal** gets a row when it does not say yet who does the work. The session that took a task puts it off,
  ticks and closes it without another row; `updated` has the time.
- **Two sessions** that take one task wait for each other on the lock of the document. The second is told who has it.
- **The text is judged before a byte is written**, by the rules of the backlog check. A process killed during the
  move leaves one file.
- **Open work is refused everywhere.** A repository dates its rules (`taskBodySince`, `taskEvidenceSince`), and an
  older task owes them nothing; `done` refuses its open items all the same. Without `rules.vocabulary` the lists
  cannot be told apart: `show` says so, and `tick` and `done` are refused.
- **Live numbers become words** when a task is closed: what each is now, without its link
  ([document-media.md](./document-media.md#live-numbers)).
- **A move puts the fields of the header** in the order the repository declares. Every command leaves `title` first, `description` second and the number [last](document-id.md#the-order-of-a-header).
- The Git index is not touched. Exit code 1 is a refusal, 2 a command that was not understood; `--json` prints
  `devkit-task/v1`.

## Written, checked, delivered

Three facts of a task, and only the second is a stage:

| Fact | Where it is | Who writes it |
|---|---|---|
| its code is written and waits for a check | `checked-by` in the header; `taskWorkState` of the card is `checking` | whoever does the task, with `devkit task check` |
| it is done: written and checked | the folder `done` | the run that checked it, or `devkit task done` |
| it is in what a person has installed | `docs/deliveries/<product>.<machine>.json` | the installer, with `devkit task delivered --from` |

Neither a release nor an installation keeps a task open. Delivering a batch is one task of its own.

### A task that waits for a run

```bash
devkit task check fix-the-row --run app-check --parts names,freeze
```

```yaml
checked-by:
  - run: app-check
    parts:
      - names
      - freeze
    items:
      - The row keeps its width while the window is resized
    since: 2026-01-31 10:00:05 +02:00
```

`run` is the label of `devkit run`. `items` are the open acceptance items unless `--item` names others.
`taskWorkState` answers `checking` when every open item of the task waits for a run, `returned` when one of the
runs failed, and `writing` otherwise. A task that is `checking` is outside `maxInProgressPerAddress`.

When a `devkit run` of that label ends, it finds the tasks of its project that wait for it. Nobody lists them in
`--task`. They are looked for where the machine keeps the project (`devkit projects`), so a run in a copy of the tree
finds them by its `--project`. A project named so and found nowhere is said as `task-project-not-found`.

| The run | The task |
|---|---|
| every part of the task passed | its items are ticked, with the label, the parts, the time and the id of the run as evidence; with nothing else open it goes to `done` |
| a part of the task failed | `failed` is written into the entry and the task is `returned`; `devkit task check` asks again |
| only parts of others failed | the same as passed |
| its sources are older than `since`, it was stopped, or it did not reach the part | nothing; the run's output says why |

- **Sources.** A run counts when its code was taken at `since` or later. That is its start, or
  `devkit run --sources-at <instant>` for a run on a build made earlier. Such a run has to say it.
- **Parts** are steps of the run. One that counts its steps by lines passes a step as soon as the next begins, so a
  program that goes on after a failure names it with `--progress-failed <regexp>`. Without it a failed run
  proves no part.
- **One delivery in several runs.** Parts that passed in different runs of the label count together when the runs name
  the same delivery (`devkit run --delivery`). Each part is asked of the newest of them that reached it. A board gets
  the same answer from `answerCheck(check, runs)`.
- **An item closed by hand** waits for no run: `checkedBy` of the card leaves it out, and `devkit task tick` removes it
  from the header.
- **Two runs for one item** close it together: it is ticked by the last of them, with both as evidence.
- **A run that ended unseen**, killed or started by a program and not by `devkit run`, is read by
  `devkit task settle`. It may be called at any time and writes no answer twice.
- The records of runs are those of the machine, so the tasks have to lie in a checkout on it.

### One list of checks for a batch

Several sessions write in one repository and one of them checks it ([a batch](./shared-run-admission.md#one-session-starts-the-runs-of-a-batch)).
A task is closed when its code is written, and what is still to be checked lies in one task whose acceptance is the
list of all of it:

```bash
devkit task written fix-the-row a1 run:app-check/names a2 "drag the edge of the window" a3 "after:the installed app shows it"
```

```markdown
- [ ] The row keeps its width while the window is resized.
  From: `2026-01-31-fix-the-row.md`, a1, `node:session#a1b2c3d4`, 2026-01-31 10:00:05 +02:00
  Check: `run:app-check/names`
```

- **The list** is the one the open batch names (`devkit batch open --list`), or `--to <task>`. It lies in the repository
  of the task. The words before each value are those of `rules.vocabulary` (`checkList`).
- **What proves an item** is said for every open item: words, a run as `run:<label>`, its parts as
  `run:<label>/<part>,<part>`, another project's as `run:<label>@<project>`. `--run <label>` answers for the items that
  are not named, and a run in `checked-by` of the task answers for its own.
- **`after:`** before it says that it is seen only when the release is out. Such an item does not hold a release.
- **In the task** the item becomes a moved line that names the list. No box is ticked.
- **Several sessions at once** wait for each other on the lock of the list. A command that is given again writes nothing
  twice. When the task cannot be closed, its items are taken out of the list again.

When a `devkit run` ends, its answer goes into the list as it goes into a task that waits for it:

| The run | The item |
|---|---|
| every run it names passed | ticked, with the label, the time and the id of the run |
| it failed | open, with what the run said. The output names it under the session that wrote the code. DevKit sends no letters |
| it failed after an earlier one passed | open again: the last round counts |
| its sources are older than the item, or it did not reach the part | nothing |

An item ticked by hand is somebody's word, and no run takes it back.

### A release waits for the list

`devkit task shippable [<list>]` answers whether the list lets the tree of this directory out. Exit code 1 names what
holds it (`check-list-open`):

- an open item, except one for after the release: those are only counted;
- an item proven by a run of another tree of this repository. The run keeps a digest of the files, so a commit
  between the check and the release changes nothing and an edit does;
- an item whose run this machine does not know.

Items proven by runs of other repositories of the project are counted apart, because their tree is not the one released.
The `tag` stage of [a library](./release-library.md#the-stages) asks the same of every open batch of its repository.
A project with a release of its own runs the command before it makes a tag.

The list has to lie in another repository than the released tree, such as the private working one. A result written into
the tree would make it another tree than the one that was checked: `check-list-in-released-tree`.

### What is installed

The installer says it once, after it put the build in place:

```bash
./compare-installed | devkit task delivered --from -
```

```json
{
  "schema": "task-delivery/v1",
  "product": "app", "machine": "desk", "build": "1.2.0-abc",
  "installedAt": "2026-01-31T10:00:00+02:00",
  "covers": ["app/Sources/**"],
  "differs": [{ "path": "app/Sources/Row.swift", "kind": "newer", "copy": 1769846400000, "tree": 1769850000000 }]
}
```

`differs` lists the files the build has otherwise than the tree: `newer` in the tree, `other`, `added` to it
(`copy` is `null`) or `gone` from it (`tree` is `null`). The next delivery of the product to the machine replaces
the file. It names a machine, so a public repository refuses it.

The same call ends the delivery of the product to that machine that `devkit delivery start` opened, and shows what its
time went to ([delivery-stages.md](./delivery-stages.md)).

`devkit task delivered` names the closed tasks that are missing. `taskDelivery(card, text, delivery)` answers for one:

| Answer | When |
|---|---|
| `not-delivered`, certain | an exact file of its `footprint` differs, and the installed one is older than the task |
| `not-delivered`, not certain | the file may have been changed by another task: `footprint` names its directory, or only the text of the task names it |
| `changed-since` | the installed files are from the time of the task, and the tree changed them after it was closed: mostly the work of others, and no sign that the task is missing |
| `delivered`, certain | none of the files in its `footprint` differ, and it was closed before the build was installed |
| `delivered`, not certain | the same of the files its text names by their whole path, when it has no `footprint`: it may have changed a file it does not name |
| `unknown` | everything else: a task that names no file of the product, or whose times cannot be read |

A path written in the text has to agree with the path of the file, directories included. A name that is `gone`
from one place and `added` to another is one moved file, and the time of the installed one is that of the `gone`.

## Reading a repository

`read` takes the backlog roots and the vocabulary from the passport. A passport that cannot be read is
said in `passportError`; the usual layout is used, and the tasks are still read. Without `stages` the
answer also holds the files that stand outside every stage, and `outbox: true` adds the drafts.

A reader is made once for the life of a program. It remembers a card by the file's inode, size and
change times, so a second pass lists the directories, asks `stat` and opens no task. The memory of a
directory holds what stands in it now: it grows and shrinks with the backlog. Cards are shared between
calls and are not to be changed.

A project may keep its source and its tasks in two checkouts; `describeProject` of
`stitchdevkit/project` names them, and each is read by its own root.
