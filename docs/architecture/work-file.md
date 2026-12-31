---
title: The file of a work
description: A document whose header describes the fields of its own records, how a program reads it, and what the check says of a mistake.
type: architecture
status: active
created: 2026-12-31 19:07 +04:00
updated: 2026-12-31 19:07 +04:00
---

# The file of a work

A work is something made in many tries: a part for a printer, a film, a journal of trips. Its records carry values, and the file says how to read them. Whoever starts the work names the fields. DevKit and the program that shows the work know only the types.

```yaml
---
title: A bracket for a shelf
fields:
  - name: Material
    type: text
  - name: Tolerance
    type: number
    unit: mm
  - name: Model
    type: file
  - name: Price
    type: money
view:
  card: [Model, Material, Price]
  sum: Price
  group: Material
---
```

- A work is a Markdown file with `fields` or `type: work` in its header. It may lie in any folder, also without Git.
- The types, the keys of a field and the places of `view` belong to `stitchkit/fields`. DevKit adds no word to them.
- The header holds no values. They lie with the records, and an edit of the file changes none of them.
- Every word is text, as it is written: `012`, `true` and `2026` are names like any other. The words of `options` keep their order, also those that are numbers.

## In a program

`stitchdevkit/quality/work-file` is browser-safe.

| Call | Answer |
|---|---|
| `isWorkFile(text)` | whether the header makes the document a work |
| `readWorkFile(text)` | `{id, title, fields, view, problems}` |

A problem is `{level, line, code, args, text}`. `text` is English. A window says it in its own language by `code` and `args`. A place that is wrong is left out, and the rest is read. A header that is not YAML has no fields and one problem.

## What the check says

`devkit doc check` and the step `works` of `devkit quality check` read every work and name everything wrong at once:

```text
docs/works/bracket.md:5 warning: field "Date": this version does not know the type "mony". It knows text, number, money, date, choice, file, relation. Did you mean money?
docs/works/bracket.md:12 error: view.card: there is no field "Phot". There are Who, Photo. Did you mean Photo?
```

- **An `error` is wrong in every version**, and the check exits 1: a field without a name or a type, a choice without words, one word in two fields, a place of `view` that names no field or one of another type.
- **A `warning` is a word this version does not know**: a type, a key, a place, a tone. It is printed, and the check stays green, so an earlier DevKit does not close a project that uses a later type.
- `Price #1` without quotes is `Price` and a comment. That is a warning with the quoted form.

**A work lies in a private working repository.** Where `.passport.json` says anything but `identity.policy: own-private`, others read the repository, and the check refuses the file: it belongs into the private repository of the project. A folder without a passport may hold one.
