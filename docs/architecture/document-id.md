---
title: The number of a document
description: Why every document and task of a private working repository has an `id` that never changes, what it looks like, who gives it, and what the check refuses.
type: architecture
status: active
created: 2026-12-31 15:03 +04:00
updated: 2027-01-01 01:15 +04:00
---

# The number of a document

A document is renamed, a task goes from stage to stage, and either is handed to another project. The file name says what it is about; the field `id` says which one it is. It is the last line of the header, one for tasks, research, decisions and architecture, and it never changes.

```yaml
---
title: Round the totals
description: Two reports round differently.
status: active
id: kmbxk8ic
---
```

- **Eight signs**, small letters and digits, a letter first. A number that starts with a digit can be read by YAML as a quantity: `1e234567`.
- **The last sign is counted from the seven before it.** A number somebody made up is told from one DevKit gave, in thirty-five cases of thirty-six.
- **Only DevKit gives it.** A program reads the field and asks `newDocumentId()` for a new one.

## Who gets one, and when

**Only a private working repository has them**, one whose `.passport.json` says `identity.policy: own-private`. In a public one, and in the source a client reads, which names no policy, a document carries no `id`: `devkit task` writes none, `devkit doc id --write` writes nothing, says why and exits 1, and `--machine` does not count the documents as missing one. A folder without a passport declares nothing: it is given no numbers either, but one that a program wrote there is not refused.

- A new task gets it from `devkit task new`. One written before that gets it when `devkit task` next moves it to another stage.
- Any other document gets it from `devkit doc id <file> --write`.
- `devkit doc id` without `--write` lists the documents of the repository that have none and writes nothing. With it, every document with a header and every task that is not closed gets one. Nothing but that line and [the order of the header](#the-order-of-a-header) is written: an edit nobody has committed stays, and Git's index is not touched. A second run finds nothing to give.
- A closed task gets one when it is named: `devkit doc id docs/backlog/done/<task>.md --write`.

- `devkit doc id --machine` reads every repository `devkit projects` finds on this machine: how many documents of each have no number, and each number that stands in two of them, exit 1. It writes nothing.

**A repository gets no numbers while its own DevKit refuses them.** One that declares a `stitchdevkit` from before 0.338.0 in its `package.json` checks itself with that version, which knows no field `id`. `devkit task` leaves its tasks without a number, and `devkit doc id --write` writes nothing, says why and exits 1. After the update the same command gives them.

**A task written for another project gets none.** In `docs/outbox/<recipient>/` it is a draft, and the DevKit of the recipient may refuse the field. The recipient gives the number.

A file without a header cannot carry a number and is listed with the reason. `--json` answers `document-ids/v1`, and `machine-document-ids/v1` with `--machine`.

## What is refused

`devkit doc check` and the step `document ids` of `devkit quality check` refuse, with the file and the line:

- a value of another shape, or one whose last sign does not fit;
- any number outside a private working repository: the line is taken out;
- one number in two files. A copy takes its line out and gets a number of its own.

A document without a number is not refused.

## The order of a header

A person reads `title` first, `description` second, and nobody reads the number, so it stands on the last line, right above the closing `---`. What stands between is in the order its author wrote it; a task has [an order of its own](task-cards.md) there. This holds for every document with a header, in any repository, with a number or without one.

- **Whatever DevKit writes comes out in this order**: `devkit task`, `devkit doc id --write`, `devkit quality stamp` and `devkit quality backlog --write`. A field somebody added under the number by hand is above it after the next such command.
- **`devkit doc check` and the step `document headers` of `devkit quality check` refuse another order**, with the file and the first line that is out of it.
- **`devkit doc order --write` puts every document of the repository in order**, closed tasks too, or the ones that are named. Lines are moved and none is changed, so `updated` and the journal stay as they are; a second run finds nothing to move. Without `--write` it lists what is out of order and exits 1. `--json` answers `document-order/v1`.

A header where a moved line would say something else, such as an alias above its anchor, is left as it is, named, and edited by hand.

## In a program

`isDocumentId`, `documentIdProblem` and `DocumentIdSchema` are browser-safe, in `stitchdevkit/quality/backlog/browser`. `stitchdevkit/quality/backlog` adds `documentIdOf(text)`, `newDocumentId()`, `giveDocumentIds()` and `inspectDocumentIds()`, which takes several repositories and names a number that stands in two of them. A program that puts a task into a repository asks `documentIdRefusedBy(root)` before it gives a number: the answer is the reason to give none, or `null`. Where the answer is a reason, a task that arrives with a number loses the line, or the check of the repository turns red; elsewhere the number stays. `readTaskCard()` answers the field as `id`, `null` for a task without one. A program that writes a header of its own passes the text through `withOrderedHeader(text)` of the same entry: it answers the text in order, or `null` where that would change what the header says.
