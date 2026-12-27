---
title: Task cards
description: One function that turns the text of a task into a card, a reader that takes the cards of a repository from its folder, and the rules for who does a task and what still holds it
type: architecture
status: active
created: 2026-12-24 17:58 +04:00
updated: 2026-12-24 17:58 +04:00
participants:
  - role: authored
    harness: Claude Code
    model: Opus 5.6
    at: 2026-12-24 17:58 +04:00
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
`session` is it without the marker of a subagent. The limit of tasks in progress
(`maxInProgressPerAddress`) counts by the same function.

## What still holds the task

`taskWaits` reads six fields of a card (`TaskWaitSubject`), so a catalogue that keeps tasks in a shape of
its own passes only those. What a card cannot know comes from the caller: `now`, `taskOf(ref)` and
`publicationOf(requirement)`. Each wait has a `state` and the `reason` for it.

| State | When |
|---|---|
| `holds` | the task before it is open or frozen, or what it requires is not published; an entry of `waiting-on` |
| `released` | the task before it is closed, and everything required is published; an event whose `until` has passed |
| `unknown` | the task before it was not found, the reference names no task, the publication is not known, or the entry cannot be read |

A term on a person or a session is a wish, so it releases nothing. A date in `until` lasts through that
day in UTC. A task in `done` or `icebox` waits for nothing.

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
