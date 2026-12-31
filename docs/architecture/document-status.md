---
title: What a document is, how it stands and who has read it
description: The closed words for `type` and `status` of research, decisions and architecture, the names a person reads for them, the rows of `reviews`, and the check that refuses anything else.
type: architecture
status: active
created: 2026-12-29 16:49 +04:00
updated: 2026-12-30 04:47 +04:00
---

# What a document is, how it stands and who has read it

A document outside the backlog says two things in its header: what it is (`type`) and how it stands (`status`). DevKit owns the words, checks them and exports them, so a program that shows documents keeps no list of its own.

| Folder | `type` | `status` | Meaning |
|---|---|---|---|
| `research/` | `research` | `waiting` | the answer is there and a decision is not |
| | | `completed` | the answer is there and nothing is left to decide |
| | | `outdated` | no longer true or no longer needed |
| `decisions/` | `decision` | `accepted` | in force |
| | | `superseded` | another decision stands in its place, named in `superseded-by` |
| | | `outdated` | no longer in force, with nothing in its place |
| `architecture/` | `architecture` | `active` | describes the system as it is |
| | | `outdated` | describes a system that is gone |

- The folders are those of every documentation root of the repository (`layout.documentationRoots`, else `docs`).
- **Research that is still being written** has no status of its own: a task holds the work, and the document comes with its answer.
- **A decision not to do something** is `accepted`: it is in force.
- **`superseded-by`** is the file name of the other decision, or a list of them. `<owner>/<repository>:<path>.md` names a decision elsewhere and is not looked up.
- A `README.md` is no document of its folder. A file without a header in a folder of its own, such as `research/<name>/notes.md`, is material of a document and is only counted.
- Tasks are not read here: a task says how it stands by the stage of the backlog.

## What is refused

`devkit doc check` and the `document status` step of `devkit quality check` refuse, each with the file, the line, the word and the words that may stand there:

- no `type`, or one that does not match the folder;
- no `status`, or a word that is not one of the type;
- a `superseded` decision that names no other, itself, or a file that is not there.

**Only documents written or changed from 2026-12-30 00:00 +04:00 on are refused.** The date is `updated`, else `created`, else the one the file name starts with. A document with none of them is new when Git does not have it yet or a commit since then added it; where Git cannot tell, as in a shallow clone, it counts as earlier. Earlier documents turn no check red: the check says how many there are, and each is asked when it is next changed.

## What was taken from a research

The items of a research stand under its `## Plan`, one for every action that can be taken alone, in the markup of a task. Three labels stand under an item: the task that does it, and what was measured before and after.

```markdown
## Plan

- [ ] Remove the empty waits
- [ ] Keep the program of the checks
  Task: `owner/shop:2026-01-12-keep-the-program.md`
  Before: 24 GB copied in a day, 2026-01-12 09:00 +04:00
- [x] Build on all cores
  Task: `2026-01-12-build-on-all-cores.md`
  Before: 96 s, 5 builds, 2026-01-12 09:00 +04:00
  After: 41 s, 5 builds, 2026-01-13 11:20 +04:00
- Rejected: buy a second machine — the line was empty once measured
```

| State | How it is written | Taken |
|---|---|---|
| `open` | an open box without `Task:` | no |
| `task` | an open box with `Task:`, a ticked one without a number before or after, or `- Moved:` | no |
| `measured` | a ticked box with a number in `Before:` and in `After:` | yes |
| `rejected` | `- Rejected: <what> — <reason>` | yes |

- **The share** is the measured and the rejected of all items, rounded down, so 100 is said only when nothing else is left. A research without items has none, which is not 0.
- **The words** are those of the vocabulary the repository declares (`rules.vocabulary`): `Task`, `Before`, `After` in `en`, `Задача`, `Было`, `Стало` in `ru`, `任务`, `之前`, `之后` in `zh`. A vocabulary of its own names them in `researchItem`, else they are the English ones.
- They are labels of a research alone. Under an item of a task the same words are prose of its evidence.
- `readResearchPlan(text, vocabulary)` of `stitchdevkit/quality/backlog/browser` answers the items, how many stand how, and the share, from the text alone.

`devkit doc check` and the `document status` step refuse, with the line of the item: a tick without a number in either line, where the moment of a measurement is no number; a rejection without a reason; a `Task:` that is neither the file name of a task nor `owner/repository:file.md`. This holds for a research written or changed from 2026-12-30 05:00 +04:00 on, in a repository that declares its vocabulary.

## Who has read it

A program that shows documents can write into the header that a person has read one. Any document outside the backlog may have the field `reviews`; a task may not.

```yaml
requested-by: Reader
reviews:
  - by: Reader
    at: 2026-12-29 19:20 +04:00
    device: iPhone
    revision: "ad739564f035405a"
    note: "Check it on the phone"
  - by: Reader
    at: 2026-12-29 19:25 +04:00
    device: MacBook
    revision: "ad739564f035405a"
    undone: true
```

| Field | Required | What it holds |
|---|---|---|
| `by` | yes | who read the document |
| `at` | yes | when, as `YYYY-MM-DD HH:MM +HH:MM` |
| `device` | yes | the device it was read on |
| `revision` | yes | the first 16 characters of the sha256 of the text below the header, trimmed, with `\n` line ends; in quotes, because YAML reads digits alone as a number |
| `note` | no | what the reader wrote |
| `undone` | no | `true` on a row that takes the reading back |

- Rows are only added, the latest last.
- The field stands after `requested-by`. `devkit quality stamp` puts its own fields around it and keeps every row.
- `devkit doc check` and the `document reviews` step of `devkit quality check` refuse, with the line: a row without a required field, a moment in another form, an unknown field, a value that is not what the table says, an empty list, the field written twice, and the field in a task. This holds for every document, whatever its date.
- Whether `revision` is still the text of the document is not checked: a document may change after it was read, and the row says which text it was.

## The list

```bash
devkit doc status [paths...] [--documentation-roots <a,b>] [--json]
```

Prints how many documents of each type stand how, the research that waits for a decision, and every document that does not say how it stands, the earlier ones apart. It lists and does not judge, so it exits `0`; `devkit doc check` is the check. `--json` is `document-status/v1`.

## In a program

`stitchdevkit/quality/backlog/browser` and `stitchdevkit/quality/backlog` export:

| Export | What it is |
|---|---|
| `DocumentTypeSchema`, `DOCUMENT_TYPE_FOLDERS` | the types, and the folder of each |
| `DOCUMENT_STATUSES` | the words of each type, in order |
| `ResearchStatusSchema`, `DecisionStatusSchema`, `ArchitectureStatusSchema` | the same as schemas |
| `documentTypeName(type, language)` | what a person reads for a type |
| `documentStatusName(type, status, language)` | what a person reads for a status, or `null` for a word the type does not have |
| `DOCUMENT_STATUS_SINCE` | from when a document has to say it |
| `readResearchPlan(text, vocabulary)`, `ResearchPlanSchema` | the items of a research and the share that was taken from it |
| `DocumentReviewSchema`, `REVIEWS_FIELD` | one row of `reviews`, and the name of the field |

`language` is `en` (the default), `ru` or `zh`. `inspectDocumentStatuses` of `stitchdevkit/quality/backlog` reads the files and answers the report of the command.
