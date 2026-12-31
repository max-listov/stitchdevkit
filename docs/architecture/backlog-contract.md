---
title: Backlog reference contract
description: The grammar of a reference between tasks, one checker with a repair mode, and the conformance corpus as a package export.
type: architecture
status: active
created: 2026-09-01
updated: 2026-12-30 04:47 +04:00
---

# Backlog reference contract

## Relation kind and the direct composition of tasks

`stitchdevkit/quality/backlog/browser` (also re-exported from `stitchdevkit/quality/backlog`) exports `TaskRelationKindSchema`, `TaskRelationTargetKindSchema`,
`TypedTaskRelationSchema`, `TaskRelationSchema`, `TaskRelationsResultSchema` and
`readTaskRelations(frontmatter)`. The parser accepts YAML frontmatter without `---` and returns
`entries` and `issues`; `line`/`column` start at one inside that block. On an error a partially
read result must not be taken as a success. A scalar, a comma/semicolon string and block/flow
lists of strings are kept; a list also accepts `{ref, relation, kind?}` entries.
Whether a field is present is decided by the YAML mapping: `"related": …` and `{related: …}`
are equivalent to an ordinary block header. `planTaskOf` gets the parents from the same parser;
a relation error makes the task unreadable for the plan, not partially accepted.
Aliases of the container, of an entry and of `ref` are resolved in the document's context with
`maxAliasCount: 100`; the source position points at the use of the alias. An unresolvable
or excessive expansion gives `relations-invalid-yaml`, and a cyclic value does not
pass the relation schema.

```yaml
related:
  - docs/research/context.md
  - ref: 2026-09-01-first-program.md
    relation: part-of
    kind: task
  - ref: other/repository:2026-09-01-second-program.md
    relation: part-of
```

A string and `relation: related` mean context only. They give no composition, progress or
blocker. `part-of` points from the current child to an ordinary parent task; a child
may belong to several tasks. The reverse composition and progress are derived from the direct edges,
and parents are not merged through a shared child. Only `part-of` requires a task source and a
task target; a context reference may point at a document. `depends-on`, `pipeline`
and `order` keep their own semantics. There is no separate `umbrellas` field.

The optional `kind: task | document` constrains the kind of the target. If a task and a research
document have the same name, `{ref: 2026-09-01-context.md, relation: related, kind: task}`
selects the task without a path through its stage; `kind: document` selects the document. Without `kind`
the match stays `ambiguous-relation-target`. This is a constraint, not a conversion:
two tasks with one name stay ambiguous, a document does not become a task, and
`part-of` with a document target is rejected. The literal path `docs/research/context.md`
keeps selecting the research document. The same rules apply to a repository-qualified `ref`.
`unresolved` keeps an explicitly declared `kind`, so that the next check of the complete catalog
does not lose the constraint. An empty `kind` field and an unknown kind are rejected by the schema.

`stitchdevkit/quality/backlog/browser` (also re-exported from `stitchdevkit/quality/backlog`) exports `RelationDocumentSchema`,
`TaskRelationGraphSchema`, `relationDocumentId` and `inspectTaskRelationGraph`.
The catalog holds `{repository, file, kind, relations}`; `file` is a normalized path,
`kind` is `task` or `document`. `completeRepositories` explicitly names the repositories
whose completeness the caller confirms. Without completeness a reference stays in `unresolved`
rather than becoming a missing target or a proven graph. A complete catalog detects
ambiguous/missing targets, self-references, duplicates and `part-of` cycles, including across
repositories. `issues` must be handled before projection; cyclic edges are not to be taken as
successfully accepted composition. Only `edges` with `relation: part-of` give direct membership.

`inspectBacklogContract` returns `relationDocuments` and `taskRelations` without losing
metadata. For a federated check the `relationDocuments` of other repositories and
`completeRelationRepositories` are passed in; the repository's own documents are read from the declared roots.
Finding positions are Markdown lines counting the opening fence, unlike the parser DTO.
A consumer uses this contract, not a YAML parser of its own. Historical documents are not
rewritten en masse; findings of closed records stay in `unsettleable`.
The hand-authored corpus lives in `packages/sdk/quality/test/fixtures/task-relations-conformance.ts`.

## The historical implementation field

An `implementation-repository` equal to the task's own repository key is a tautology.
In active tasks it is the actionable `implementation-repository-is-this-repository`.
In a closed immutable `done` receipt it is a historical fact in `unsettleable`, with no
repair and no demand to rewrite the archive. The lifecycle/completion obligations of a closed
receipt are still checked separately; immutable does not automatically mean correct.

## Applying a proposed repair

Inspection returns `repairs` and `repairOriginals`: the repaired and the original bytes
of one read. `repairBacklogContract` keeps the stage policy and, before writing, compares
the current file with the original. A file changed after inspection is rejected with
`backlog-repair-source-changed`; the report has to be recomputed, and other people's edits are not rolled back.
The write goes through a unique sibling temporary file, a file sync and an atomic rename that
keeps the mode. Symlinks and paths outside the root are rejected. This protects against stale proposals and
an interrupted write; it is not a filesystem CAS: an uncoordinated external writer in the narrow window
between the last check and the rename needs a shared lock on its own side.

A repair of the header order checks the YAML parse and the equality of the values of every kept field.
If moving an alias before its anchor makes the YAML invalid or changes the resolved value,
the finding stays without an automatic repair; the candidate does not enter `repairs`.

## One rule from which everything else follows

**A reference names a file and never names a stage.**

A task moves between `inbox/`, `planned/`, `in-progress/`, `icebox/` and `done/` several times
in its life. Any reference that contains a stage is a breakage scheduled for the target's next
move. This was measured, not assumed: one backlog carried thirty-two stage references,
six of which were dead before anyone looked.

Hence: **the file name is the task's identity**. There is deliberately no separate `id:` field. On a fleet
of about three thousand tasks an explicit identifier took hold in one; a convention nobody
follows is not an identity scheme, and every tool already reads the file name.

## Grammar

```text
<name>.md                   a task in this backlog
<key>:<name>.md             a task in another backlog
<key>:<path>                a stable document in another repository
<path>                      a literal path inside this repository
```

Parsing returns a discriminated union or **a refusal with a reason and a hint**. Refusals are part
of the grammar, not an add-on: two independent readers of one grammar always agree on the happy
path and diverge at the edge, so a corpus made of valid strings measures nothing.

The separator `:` cannot occur in the right-hand part, and that is not luck:
`RepositoryRelativePathSchema` forbids `:` inside a repository-relative path. The agreement
is pinned by a test, not left to coincidence — otherwise a later loosening of the path schema would silently make
`owner/repo:a:b` ambiguous.

## Shape is a property of the document, not of the value

A field of references is written in three ways, and all three are valid YAML:

```yaml
related: a.md, b.md            # scalar
depends-on: [a.md, b.md]       # flow sequence
related:                       # block sequence
  - a.md
  - b.md
```

Parsing works on the document, not on the line. The reason was measured: a check that read only the field's
line physically could not see the second element of a list — and **168 stage references lived inside
sequences in eighteen backlogs**, 25 of them in the backlog of DevKit itself, whose gate meanwhile
reported "every reference names a file". A green report reads as "no violations", though it meant
"no violations in the part I parsed", and that costs more than a red one.

A repair returns in the shape it came from: a sequence element stays on its own
line. Rebuilding the field into a scalar would repair the reference and reformat the document around it along the way
— a second edit nobody asked for, and the first thing a reviewer would revert.

Fields are read **only in the frontmatter**. Earlier the pass went over the whole file, so a document
explaining this contract had to contain an example of a bad reference — and was declared a violator of
itself, and `--write` would have rewritten the example into a correct one.

## Which fields carry references is declared by the repository

`referenceFields` defaults to `['related', 'depends-on']`, but it is an input, not a constant: the convention
belongs to the writing repository, for exactly the same reason the key is opaque. In the CLI it is
`--fields a,b`.

## A release requirement strengthens an existing dependency

`release-requirements` does not create a second dependency system. Each entry refers with the field
`task` to an exact value from `depends-on` or from the earlier `blocked-by` the repository declares, and
adds five publication coordinates: `task`, `project`, `registry`, `package`, `version`.
The coordinates are required, unknown and repeated fields are forbidden, and `version` is an exact SemVer without
a range. An ordinary `depends-on` without a release requirement keeps its former meaning.

Quality checks only the recorded contract. The fact of a confirmed publication belongs to the Base
journal: lifting the wait requires a completed target and `state: verified` of the exact publication, not an inference
from the repository name, a closed file or a successful intermediate stage.

## A token that names no document is not a defect

A references field lawfully contains what is not a reference: the pipeline convention writes phase labels
(`depends-on: [S1, S3]`), and the backlog convention explicitly allows a phrase when the dependency lives in
another project and has no file here.

The boundary is drawn by **claim**, not by field name: a token with a path separator, with `.md` or with
a task's date prefix asserts that a document exists — and an assertion may be false.
`S3` asserts nothing, has nothing to lose in a move, and the contract does not touch it. Checked on
a live tree: without this boundary 20 phase labels in one foreign backlog would have become findings where everything
is correct — and a gate that fires on sanctioned use teaches people not to read it.

The cost of the boundary is named: `placement-binding-catalog` reads as a note, while
`2026-08-24-placement-binding-catalog` is caught as a broken task name — and is repaired by appending
`.md` when such a task exists in the backlog. Eighteen such `depends-on` turned up in the DevKit backlog:
the names were real, the extension was missing, and every tool that read them found nothing and kept quiet about
it.

## The key is opaque, and that is a boundary of responsibility

The package carries the **grammar**; which keys exist is a registry the consumer supplies.
The registry is senior to the declaration, because the registry is an input of `inspectRepositoryContent`: identity
is **issued** to a repository, not claimed by it. A package that also decided the shape of a key would be
a second issuing authority over one name, and two authorities over one name will one day diverge.

Half of this is enforced by code, not by agreement: `repositoryId` from
`RepositoryContentDeclarationSchema` must occur in the supplied `registeredRepositoryIds`
exactly once, so absence from the registry and a duplicate in it are observable facts.

The contract sits on the **already existing** declaration. `repositoryId` and `backlogRoots` are declared
there once; a second declaration of either would be two statements of one fact, free
to diverge.

## One checker, two modes — not a migrator next to the gate

`check` and `--write` are one code. Two bodies of code that each assert what a correct reference looks like
diverge: the gate gets a new rule and the migrator never hears of it. Besides, a migrator has a poor
profile for a lockstep package — it is one-off per repository, yet ships to everyone forever. A checker with
a repair mode earns its permanence honestly: wrong references are written after the migration too.

`--write` applies **exactly the** repairs that `check` reported.

**A repair is proposed only when the named task actually exists.** A reference
to a task that does not exist looks exactly like a reference to one that moved, and an "obliging"
rewrite by name would turn a visible breakage into an invisible one. Such cases are reported
under a separate reason that says plainly that removing the stage will not save them.

## What is checked

| reason | why it is a defect | repaired |
|---|---|---|
| `stage-in-reference` | the reference breaks at the target's next move | yes |
| `stage-in-reference-and-dead` | a stage plus a missing target | no |
| `malformed-task-name` | the name claims to be a task but is not one | yes, if `<name>.md` exists |
| `unknown-reference` | a bare name that is neither in the backlog nor in the readable documentation roots | no |
| `prose-in-reference-field` | the field holds a note, not a list of references | no |
| `one-name-two-stages` | one identity in two places | no |
| `status-contradicts-directory` | half of an unfinished move | no |
| `priority-outside-vocabulary` | the board sorts by `high \| normal \| low`, a foreign word there is a "normal" task, and the author learns of the mistake only when the task does not rise | yes for `P1`/`P2`/`P3` in an open task; another word is not guessed; in `done/` it is only named |
| `category-outside-vocabulary` | the category value is not in the shared vocabulary or has another YAML shape | yes, only for `fix` → `bug`, if the rest of the header data is kept |
| `unknown-stage-folder` | the task file lies outside the five canonical stages or is nested deeper than a stage's file | no; the file has to be moved into a stage |

A task declares its stage twice — by directory and by the `status:` field. The redundancy is kept
deliberately, as a checksum: two statements of one fact, free to diverge, one day
diverge, and that divergence is what an unfinished move looks like from outside.

A reference through a key is **not resolved**: the repository it names is somewhere else,
and a gate reporting it unreachable would report the boundaries of its own checkout as a
defect of the document.

The `priority` vocabulary is `TaskPrioritySchema` in `stitchdevkit/quality/backlog/browser`, a module without Node:
the board in the browser checks with the same schema the gate refuses with. Replacements are named only for
spellings with an unambiguous meaning (`P1` is the top of any ladder it appeared in, `P2` is ordinary work,
`P3` is what can wait); `urgent`, `medium` or a number would be the package's opinion of someone else's scale.

### Task category

`stitchdevkit/quality/backlog/browser` exports the pure Zod `TaskCategorySchema`, the type
`TaskCategory`, `TASK_CATEGORIES` and `TASK_CATEGORY_REPLACEMENTS`. The module does not import Node;
the browser board and the backlog checker use one schema.

| category | main result |
|---|---|
| `bug` | a declared contract or budget is restored, including after a regression; diagnosing a suspected defect belongs here too |
| `feature` | a new capability appeared |
| `improvement` | something existing is improved: speed, convenience, structure or a code migration |
| `research` | an answer, a document, a decision or a diagnosis is obtained with no promise of implementation |
| `ops` | a live system or a device is changed without changing the repository |

A compound task takes the category of its main result; independent results
are split into tasks. "Idea" describes maturity and is expressed by the `inbox` or `icebox` stage.
It does not turn into a category automatically. The only known replacement is `fix` → `bug`.

`category` is a top-level YAML string, in the default header order after `order` and before `tags`.
In `inbox`, `planned`, `in-progress` and `icebox` a present value is always checked;
`done` is excluded from this check. Every open task carries both
([below](#what-every-task-carries)). The finding
`missing-required-field` for `category` or `priority` names the vocabulary, and `--write` does not
choose a value. An untouched old backlog is filled in at its next edit; `done` does not require
these fields. An unreadable or missing date does not prove that a task is older than the threshold.

`devkit doctor --backlogs <project-root...> [--json]` reads only the explicitly passed
roots and their declared backlog layouts, sorts projects by the number of open tasks without
a category or priority, and shows the numbers for each field and for both at once. This overview
also counts historical gaps before the first edit, not only the current gate findings.
`done` is excluded, `icebox` is included. A repeated root is not duplicated. An unreadable project or
header has `status: unavailable`, `counts: null` and a reason, not zero. The JSON has the schema
`backlog-classification/v1`. Gaps are an inventory, exit 0; an incomplete read is exit 1.

`--write` changes only a proven replacement. Before proposing it, it checks that a repeated
YAML parse keeps the other fields: a multi-line value or a YAML anchor must not
turn the replacement into a change of other data. Numbers, booleans, null, lists, objects and
unknown strings get a refusal with a hint, without guessing.

### Where tasks live

A task is an ordinary Markdown file directly in `inbox`, `planned`, `in-progress`, `icebox` or
`done` of a declared backlog root. A task file at the root, `runtime/a.md` and
`planned/nested/a.md` each get `unknown-stage-folder`, one per file. A folder that holds
no task at all (empty, only `README.md` or other bytes) is the same finding on the folder itself,
the topmost of such folders: a backlog root holds only the five canonical stages, and a stage holds only tasks.
The directory `<backlogRoot>/outbox/` is forbidden: every Markdown file in it gives `outbox-canonical-path`,
and canonical handover drafts live in `<documentationRoot>/outbox/<recipient>/<slug>.md`. A folder
`<backlogRoot>/outbox/` without Markdown files (including one with empty recipient folders) gives no
finding: Git does not store empty folders, and a local checkout would diverge from a clean clone of the same commit. Any `README.md` and everything under
`<documentationRoot>/outbox/` remain documents and do not count as tasks. A task draft exactly
at `<documentationRoot>/outbox/<recipient>/<slug>.md` may declare an outgoing `part-of` relation
to a canonical task, but cannot itself be a `part-of` target; `README.md` and any other paths under
`outbox/` do not become `part-of` vertices. For recipients with the `public-source` or
`client-source` policy (declared through `rules.outboxRecipientPolicies`, the draft's `recipient-policy` field,
the repository's own policy or a paired `source`), a draft in `outbox/<recipient>/` is additionally
checked for the absence of private references and routing metadata (`outbox-private-reference`;
an invalid `recipient-policy` value is refused as `invalid-outbox-recipient-policy`).
Hidden names enter the same walk and checks.
An `.md` entry that is not a regular file (a symlink, a FIFO) is neither read through nor
skipped silently: it gets `not-a-regular-file`, and the plan reader names it unread.
A directory with the `.md` suffix is an ordinary folder. The scanner, the task map and the plan reader use one
denominator.

One classification of a path applies to scanning, body validation, stamp and repair.
The `backlogLanes` setting is rejected by the schema and does not allow an additional task folder.
`--write` does not rewrite a file with an invalid location, even if other fields could be
repaired; `--write-stages` admits only canonical stages. The CLI `stamp` writes
a trustworthy time in the zone declared for the document (`rules.documentTimeZone` of its passport,
otherwise the owner file `$XDG_CONFIG_HOME/devkit/owner.json` or
`$HOME/.config/devkit/owner.json`, otherwise the system zone; the order and the refusals are in the quality
README), and names the zone with its source in its output line, then reports an invalid location with exit code 1, including
after `--participant`. The `implemented-without-work` check takes the stage only from a task of the
canonical backlog, expanded roots included: a document in `research/planned` or
`outbox/planned` does not become a task because of its parent folder's name.

### Membership is not resolution

Whoever has the registry can pass it: `registeredKeys` (in the CLI, `--keys a,b`). The reference
is still not opened; all that is checked is that someone issued the claimed identity.

**Absence and emptiness are different answers, and both are deliberate.** Not passed — there is no registry, and any key
is accepted: that is all a repository checking itself can honestly say. Passed empty —
there is a registry and it contains nothing, so not a single key was issued.

Without a registry a claim is accepted silently, and this was measured on live trees, not made up:
`Base:2026-09-01-a.md` parses as a task in a repository with the key `Base`, and a URL in a references field
as a document in a repository with the key `https`. Both parse, neither exists, and nobody
reported it. A space after the colon is the only thing that separates `Base: name.md` (caught as
`malformed-task-name`) from `Base:name.md` (accepted), and a contract cannot rest on such a difference.

The check's profile was taken on twelve live backlogs: 93 key references, 5 distinct keys, all
real → zero findings. The same run with a registry from which one key was removed gives 87 findings —
so the zero was obtained by a check able to fire, not by a silent filter.

| reason | why it is a defect | repaired |
|---|---|---|
| `unknown-repository-key` | the reference names an identity the registry did not issue | no |

## An empty run is never green

`no-tasks-found` is the same defect turned on the checker itself. The report "0 tasks, every reference names a
file" reads as "the backlog is clean" and means "I did not find the backlog". That is exactly what a project
keeping its backlog in `data/docs/backlog` got: a tick and 285 unread documents behind it. The denominator
is checked before anyone believes the numerator.

Both roots are canonical: `docs/backlog` for a project whose root belongs to the code, `data/docs/backlog` for
a project that gave its root to content. The API accepted `backlogRoots` and `documentationRoots` from the very
beginning, but the CLI could name neither — now there are `--backlog-roots a,b` and
`--documentation-roots a,b`.

A fractal layout is declared by one `layout.backlogRoots` with `*` as a whole path segment,
for example `data/projects/*/docs/backlog`. Only matching directories that hold at least one stage
are expanded into roots. The report prints each concrete root; a pattern without a single backlog root
is rejected instead of a green empty run.

## A repair changes the shape of data that leaves the repository

`--write` brings a reference from a path to a bare name — that is the very point of the contract. But it is a change of
shape that is visible **from outside**: a reader resolving references by full path stops finding
them, its links become dead text, and the contract meanwhile reports green.

Measured at a consumer: 242 live references were being prepared for rewriting, and the resolver first had to be
taught to parse a bare name — to supply the stage itself and not to resolve a name that occurs in two
stages or two corpora. Whoever runs `--write` without this step gets a green contract and
dead links in the interface.

So the CLI prints the number in both modes — in `check`, before the run, and after `--write`:

```text
  242 reference(s) become a bare file name. A reader that resolves references by full path
  will not find them until it resolves names.
```

What is counted is the repairable `stage-in-reference` — exactly the set whose written form changes.
Appending `.md` does not change the form and is not in this number.

## Who answers: two facts, and no duplicate

A task names two different people, and confusing them is the root of the problem:

| field | question | type |
|---|---|---|
| `requested-by` | who asked | project key |
| `participants` | who worked on it | append-only journal |

**There is no separate "who to ask now" line, and that is a decision, not an omission.**
Being the only one, it could not help lying: it was rewritten at every handover, so the author
vanished the second an implementer appeared, and two different facts — who wrote it and who is doing it —
fought over one line. The journal answers both, and the current lead is its newest entry: a derived
value with nothing to diverge from. Reconciling the line with the journal is therefore abolished too —
there is nothing left to reconcile.

`requested-by` is optional on purpose: a task a project files for itself would write its own
key in every file forever, and a field that demands noise stays unfilled. Two rules come
cheap — when the field is present, the key is issued by the registry, and it is not equal to the repository where the task lies (the same
tautology as `owner: <this repo>`).

## Complete identity and privacy policy

The portable `participantSchema(policy)` is the shared reader/writer/validator contract.
`stitchdevkit/quality/backlog/browser` (and `stitchdevkit/quality/backlog`) exports `ParticipantModelSchema` for
consumer ingress and `participantModelStateOf` to tell `known`, `unknown` and `absent` apart.
The schema accepts an exact runtime name string or `''`, fills in no default and does not
transform the input. `participantModelStateOf(undefined)` returns `absent`, `''`
returns `unknown` and a valid name `known`; `null` and an invalid string are refused by the schema.
Classifying absence does not permit a missing `model` in an AI entry: the full
`participantSchema` requires it. For a person `model` is still forbidden.
An AI entry under `own-private` holds `role`, `harness`, `model`, `at` and at least one
explicitly known route field: a technical `address` or a human `title`.
`model: ''` honestly marks the absence of a runtime signal; a missing field, an empty YAML field `model:`
(`null`) and whitespace are rejected with the same message and under the same threshold `rules.participantIdentitySince`:
neither says "unknown" nor names a model. Before the threshold the row stays `historical`.
The only spelling of an unknown model is the empty string; prose about its own absence (the
`absentModel` phrases of every ready vocabulary from the start of a word, such as `unknown`, `n/a` or the `ru`
vocabulary's phrases for an unreported or unknown model; a lone character) is rejected as a placeholder: it is a third spelling
of one fact, and the count of unknowns diverges with it. A model value is never inferred from a parent, a name or a neighbouring entry.
A consumer plugs the same `ParticipantModelSchema` into its ingress boundary and removes its own
ban on the empty string or its own vocabulary of unknowns. If the runtime trace was checked
and is unavailable, the writer explicitly passes `model: ''`. A live field holding the earlier Russian text for "not reported"
is migrated as a known fact of the absence of a signal, keeping the original trace; an exact
model name does not emerge from it. Append-only historical rows are not rewritten,
and their audit observations and thresholds are kept. Until the consumer contract is updated, its
incompatible ingress is not considered checked by this library.
A person holds `role`, `name`, `at`, without AI fields.

The vocabulary of roles is one, `PARTICIPANT_ROLES`: `authored`, `edited`, `implemented`, `validated`,
`led`, `handed-over`. `edited` is an edit of the text without doing the work. From the hour
`rules.implementedRoleSince`, an `implemented` row from that hour on a task in `inbox` or `planned`
without a closed plan tick (except a lawful return to `planned` with a valid machine blocker in the
backlog check) or in `done` without an outcome gives `implemented-without-work`; earlier rows are not
held against it. The outcome of a closed record is a closed `[x]` in the plan or the acceptance, or a
`moved` / `rejected` outcome line (`- Moved:` / `- Rejected:` in the `en` vocabulary); this answer is one (`closedRecordHasOutcome`) and serves
`done-without-closed-boxes` as well, so a task rolled back at the owner's word and closed only by
`rejected` lines is refused by neither rule.
`stamp --participant role=edited,…` adds no row if the journal's last row is
`edited` by the same session, and moves `updated` instead. A new journal row also moves `updated` to
its own hour.
`stampDocument`, `appendParticipant` and the publication of a backlog repair use a shared lock on the canonical real path:
StitchKit `withExclusiveLock` on `.document-<sha256(real)>.lock/.git/lock` beside the document, reading and admission inside the lock,
a unique temporary with the exact mode and an atomic rename. It is one lock for both APIs and
independent CLI processes. Stamp/append keep a symlink; repair, by its contract,
refuses a symlink and checks the inspected proposal inside the lock. The lock and the unique
temporary directory have a fixed-length basename: an admissible document name
is not narrowed by appended suffixes. The temporary content lies inside its own
directory beside the lock, on the same filesystem. Git passes over the name `.git` at every depth, so
neither `git status` nor `git add --all` meets a write in progress, and no project needs an ignore rule.
Ordinary completion and a refusal remove the temporary, the lock and the folder that held them; what a killed
writer left stays unseen by Git and is removed by the next writer of the document; a dead owner is recovered by the StitchKit mechanism on proven
death on this machine. A lock without a proven owner is not taken by age. An optional
`signal` cancels the wait; a transaction already started completes atomically. An arbitrary
editor that does not use this lock takes no part in the serialization.
A document written by root keeps its owner. DevKit 0.336 and earlier locks the file
`.document-<sha256(real)>.lock` itself: such a file is waited for, or reclaimed from a dead writer, and the
folder of the same name makes that writer wait, so the two versions never hold one document together. The earlier
version cannot reclaim the folder of a killed writer: it refuses after a minute, until this version writes the document once.
`public-source` and `client-source` admit an AI signature without `address` and `title`: the writer removes
these fields, and the validator rejects a leak already written. The model and the title are not inferred from the address.
The schema checks the shape, but the source of the exact model is the runtime of the calling session.

`replyTarget(participants)` and `devkit quality reply-to <task>` answer the `address` of the entry that hands the
task over, printed as `address<TAB>role`. A chat title does not turn into an address. A closed task whose handover
has none is named and not refused: its result has been sent. The number of a task is its `id`
([document-id.md](document-id.md)); `workItemId` and `handoffId`, which closed tasks still carry, are read by nothing.

In a declared `pipeline` with a numeric `order >= 0`, the field `depends-on: —` explicitly records
an independent stage and is kept. Empty ordinary references and an empty `related` are still
subject to the check; this exception does not hide missing or unknown dependencies.

`appendParticipant` reads the policy from the document's passport and validates the entry before changing
the file. Without a declaration an explicit policy is required; an existing one cannot be overridden.
The CLI `stamp --participant` accepts a JSON object or simple comma-separated `key=value`.
The writer sets the time. Old journal rows stay in place, and `participantsOf` keeps
`model`, `address`, `title`, `name`, incomplete historical rows included.

`rules.participantIdentitySince` turns on the strict check of individual entries. The threshold is taken
by `at`, and for undated history by `created`; `updated` does not make an old author new.
An undated row appended by hand to an old task cannot be told apart from history without an
external trace: the audit shows the incompleteness but does not invent a date. Stamp does not write such rows.

The check before accepting an incoming card and before moving it to `done` reads the original
entries whole through the backlog contract while the card is in an active stage.
A successful append of one's own row does not certify the sender's signature.
An incomplete or wrong foreign signature gets an exact refusal, without inferring the model or the
route from the session name. A native thread identifier is kept as the original trace,
not as an `address` in the shape of a route key.

An ordinary backlog report assigns enforced identity findings of only the immediate
canonical `done` of the declared backlog roots to `unsettleable`. The raw audit keeps the
original fields, the counters and `disposition: enforced`; `--audit-participants` keeps
returning exit 1. This separates fixable work from an immutable record; it is not a
re-evaluation of the date the rule applies from. Missing historical roles also remain observations. Lifecycle, completion and
open items are checked independently and remain reasons for refusal in the archive.

Two rules of the same threshold concern the row itself, not completeness. First, in a private
row an `address`, if named, has the shape of a route key `<machine>:<session>`:
an ordinary named session consists of lowercase letters, digits and `.`, `/`, `_`, `-`;
a machine of lowercase letters, digits, `_`, `-`, starting with a letter or a digit.
A named session may carry its permanent id, `<machine>:<session>#<id>`: eight characters, a lowercase
letter first, then lowercase letters and digits (`host-a:session-a#k7f3q2xd`). A name can change or pass to
another session, the id does neither. A subagent marker stands after the id, `host-a:session-a#k7f3q2xd/worker`.
An address without an id stays valid, and `app/` takes none.
The native namespace `app/` accepts a UUID in the lowercase `8-4-4-4-12` form with an optional
subagent marker path, or an OpenCode ID
`ses_` with a non-empty ASCII alphanumeric suffix. Only this opaque suffix keeps
capital letters: `host-a:app/ses_a1b2C3d4` is valid, `Host-a:worker`,
`host-a:Worker` and an arbitrary `host-a:app/anything` are not.
A marker path holds one or more non-empty lowercase segments of the form
`[a-z0-9][a-z0-9._-]*`, separated by `/`; empty segments, `.` and `..` are refused.
`host-a:app/<uuid>/inventory` keeps the attribution of a participant inside its parent.
This is a provenance marker, not a native ID of its own or a promise of delivery
to the subagent; `title` is required by the same session-name threshold. The original fields
of a historical participant are not rewritten. An OpenCode `ses_` gets no marker suffix.
A native OpenCode row holds an explicit `harness: OpenCode`; another harness with a `ses_` ID
is refused on `harness`, and OpenCode with a UUID app ID on `address`. `app/` by itself
does not mean Codex. The parser does not lowercase the ID, does not change title/model and
does not confirm that the session exists or is reachable: runtime evidence and the delivery route
belong to the caller. A missing conversation mapping is not
created by a successful shape check.
A thread identifier (`node:thread:local:<uuid>`), prose and a router name before the key are not
a key; the session name is written in `title`. From the hour `rules.participantSessionNameSince` (which requires
`participantIdentitySince`) the name is written once: for
a key `<machine>:<session>` without `/` in the session part the session name is that part without the id (`sessionNameOf`),
a `title` next to such an address is refused (a duplicate or an invention), and for a nameless address
(`<machine>:app/<uuid>` or `<machine>:app/ses_<opaque>`) `title` is required; a row without `address` or with a thread identifier is refused.
Rows before the hour are judged by the earlier rule, and `stamp --participant` applies the same rule when writing.
`sessionIdOf` gives the permanent id of the session or `null`. Two addresses belong to one session when
`sessionKeyOf` gives the same for both: the id where one is written, whatever the names, and otherwise the
address without its marker. An address with an id and one without are never held to be one session, even
under one name, because the name may have passed on.
The predicate `isRouteKey` is one for the writer, the consumer and the
audit: `appendParticipant` refuses before writing, the audit names the row. Second, the journal is
append-only in time: a row dated earlier than the row above it is refused. Moments
are compared as instants, because one journal mixes `+07:00`, `+00:00` and `+0000`;
a row whose `at` names no moment is not compared and does not become "the row above". The threshold of
both rules is the `at` of the NEW row: before the threshold the row enters the audit as `historical`, after it
as `enforced`; the threshold is printed in the `participant identity` line of the report. A row with any
remark enters `incomplete`.

`devkit quality backlog . --audit-participants` is the read-only JSON
`participant-identity-audit/v1`: complete/incomplete/unknown counts and issues with file, entry,
field, disposition. A repeated run over the same bytes gives the same result. History is not
repaired and gets no guessed identity. `--write` with the audit is forbidden. Exit 0 means no
enforced violations, 1 a violation after the threshold, 2 an unknown policy or an unreadable input.

## What every task carries

An open task (`inbox`, `planned`, `in-progress`) and a draft in `outbox/<recipient>/` say two things,
in this order, at the top of the header:

| Field | What it says |
|---|---|
| `title` | what to do |
| `description` | why the task is there and what is left of it, in plain words, up to 250 characters |

```yaml
title: Open source files where they are read
description: A click on a source file opens the media player, so changes are read in another program. Not started.
```

The description does not repeat the title, and what nobody has checked is not told as done. A machine
cannot judge that, nor whether the words are plain; the author does.

They are asked of every open task at once, with no threshold, because a person chooses between tasks by
them. A closed record and a task in `icebox` keep the header they were written with. The rule has five
refusals:

| Reason | When |
|---|---|
| `missing-task-statement` | the title or the description is absent or empty; one finding names both |
| `replaced-task-field` | the open task has `now`, `future`, `impact` or `because`: each says a part of the description beside it |
| `task-description-too-long` | the description is over 250 characters; the details go to the text of the task |
| `task-description-repeats-title` | the description is the title word for word |
| `task-description-names-code` | the description holds a span in backticks or a path of a file |

`--write` writes no description: the words are the author's.

The suite also requires, from `2026-11-04 00:00 +07:00`:

| Field | Of which tasks |
|---|---|
| `created`, `updated`, `category`, `priority` | open and `icebox` tasks edited since then |
| `participants` | `inbox`, `planned` and `in-progress` tasks edited since then |

`updated` carries the day, the hour and the zone, and so does `created` of an open task written since
then. None of this is declared in a passport,
and an entry that repeats it is refused ([passport.md](passport.md)).

## What a repository requires, it declares

`requiredFields: [{ field, since, basis? }]`, in the CLI `--require participants:2026-09-01`.
The declaration adds to what the suite asks of every task; an entry that repeats it is refused.
An optional non-empty `reason` explains its threshold or scope in the text and JSON report.
An empty list does not turn off the shared requirements.

Sections of the text are declared the same way, `requiredSections: [{ section, since, basis?, stages? }]`, and asked of live
tasks alone ([passport.md](passport.md#rulesrequiredsections--the-sections-a-live-task-must-have-from-a-threshold)).

`completed` on a closed task is also a declaration, not a built-in rule: `{ field: completed, since, shape: timestamp, stages: [done] }`
refuses on `done/` without the field or with a date lacking an hour and a zone. Evidence under `[x]` (the `done`/`verified` fields)
requires `rules.taskBodySince`; without the declaration both checks are silent, and the report prints the applied threshold.

**A requirement introduced today cannot be owed for work written earlier.** Who wrote
a task half a year ago cannot be recovered, and no repair would be mechanically true:
an inserted author would turn a visible gap into an invisible lie. So a requirement carries the date
from which it starts, and **the report prints the applied threshold**:

```text
✅ backlog contract: 458 tasks, every reference names a file
   required from: participants since 2026-09-01 by created, category since 2026-11-05 by updated
```

The `basis` is which date of the task is compared with the threshold. `created` (the default) requires
the field from work written since the threshold. `updated` requires it from every open task
edited since the threshold: so the field reaches an old backlog one edit at a time, and a closed
task nobody edits any more is not asked. A date the task lacks does not exempt it
from the rule.

`created` is written by hand and the date can be shifted — that is no reason to give up the threshold, but it is exactly
why a green run must say what it looked at.

The threshold is checked by a pair of tasks on either side of the boundary and by a task with a missing date;
the absence of findings on an old backlog does not by itself prove the rule works.

## The task body — two scales, evidence under the tick

A program that shows tasks reads them as cards ([task-cards.md](task-cards.md)). A consumer reads a document's header with the same code as the check: `stitchdevkit/quality/backlog/browser` exports `frontmatterHeader` and `splitFrontmatter`.

The header is checked by the schema, the body by `stitchdevkit/quality/backlog/browser`: `parseTaskBody(text, vocabulary)`
returns the items of the plan and the acceptance with their state — open, done, moved (`moved`), rejected
(`rejected`) — the fields under an item by canonical keys (`done`, `verified`, `otherwise`,
`rollout`: indented lines, the label only at the start of a line), the outcome lines under the item
(`outcomes`) and nested steps. The words of these labels are the repository's vocabulary (below). Code blocks
are parsed per CommonMark: a fence is closed by the same character, no shorter than the opening one, so
a block of four backticks quoting a block of three stays one block, and its ticks stay
code. A project with a reconciliation of its own reads the same items, not a line template of its own:
`Regression: file::test` is the text of an acceptance item.

### Markup vocabulary

The core speaks in canonical keys; the words come from the vocabulary the passport declares:
`rules.vocabulary` is the name of a ready vocabulary (`"en"`, `"ru"`) or an object of labels for a language of its own.

| keys | what they name |
|---|---|
| `origin`, `why`, `result`, `plan`, `acceptance` | `##` sections |
| `done`, `verified`, `otherwise`, `rollout` | fields under an item |
| `moved`, `rejected` | outcome lines without a tick |
| `slice`, `audit`, `epochSummary`, `epochReleases` | epoch journal headings |
| `placeholders`, `transferStopWords`, `absentModel` | placeholder words, stop words of a transfer condition, "model unknown" phrases |
| `researchItem` | `task`, `before` and `after` under an item of a research ([document-status.md](./document-status.md#what-was-taken-from-a-research)) |

- **Ready vocabularies are data**, `packages/sdk/quality/src/locales/en.ts`, `zh.ts` and `ru.ts`, read by
  `stitchdevkit/quality/backlog/browser` (`documentVocabulary(declaration)`). A label is a string or a
  list of spellings; the first is what the writer writes and the refusal quotes. In `ru` the headings `Plan`, `Acceptance`, `Result`
  are spellings of the same section: that is how the earlier template of Russian backlogs wrote them.
- **A declaration of its own** is an object with every label key and `placeholders`; two labels of one group with one
  spelling are refused when the passport is read. The key lies under `rules`, not beside it: the catalog reader
  of an older release reads `rules` loosely and the top level strictly, so the declaration does not drop the
  repository out of the catalog.
- **Without a declaration the body is not read.** If the repository's rules read the body (`taskBodySince`,
  `taskEvidenceSince` or `implementedRoleSince`) and the backlog has tasks, the gate refuses with one finding
  `vocabulary-undeclared` on `.passport.json`. When every label of the corpus belongs to exactly one ready
  vocabulary, the hint names the exact line (`"rules": { "vocabulary": "ru" }`), and `backlog --write`
  adds it to the passport by a text insertion that keeps the rest. Labels of several vocabularies or of none are
  a refusal listing the ready ones. `stamp` and `inspectDocumentBody` refuse with the same code.
- **Unicode:** body lines, headings and labels are compared after NFC normalization; a label's colon is
  `:` or the full-width `：`, and one space (ordinary, no-break or narrow) is allowed before it.
- The frame of a refusal is English, and the vocabulary's label is substituted into it as a value:
  ``a ticked item requires concrete `<done label>:` evidence``, where the label is the `done` label of the
  declared vocabulary, in any script.

**An item's section is the nearest `##` (or `#`) above it.** A `###` subheading or deeper only names what
is under it and does not change the section: an item under `### Analysis` inside the `plan` section is a plan item and owes
`done`, and one under `###` inside the `acceptance` section is an acceptance item and owes `verified`. That is how a person
reads the document and how any consumer splits a task by `##`, so the gate and the panel cannot answer differently
about one and the same item. `item.section` is the section's role, `item.sectionHeading` its `##` heading,
`item.heading` the nearest heading of any level (for the message).

The vocabulary of sections is exact: a heading's role is `taskBodySectionOf(heading, vocabulary)`
(`plan`/`acceptance`/`result`/`origin`/`why`/`other`), compared case-insensitively. Names close in meaning
(steps, criteria, work plan) are not in the vocabulary: the body has two lists, and a third, named differently,
stays a third. A consumer that needs free synonyms for navigating the panel builds them
on top of this function, not instead of it. A heading that names both lists is recognized by
`sharesPlanAndAcceptance(heading, vocabulary)`: the items under it belong to neither, and the finding
`checkbox-outside-plan-and-acceptance` says to split the heading into two sections of the vocabulary, not to
rewrite the items as prose.

The consumer has no third list either: a band of "other" items in the panel is a legacy of tasks written before
`taskBodySince`, not the shape of a new task; in a task that owes the shape, such an item is named by the gate.

Finished Markdown can be checked before its first write through
`inspectDocumentBody({ root, file, markdown })` from `stitchdevkit/quality/backlog`.
An explicit `root` sets the passport of the checkout being checked. The path `file` gives the stage and stays
relative to the checkout in every finding. A line number refers to the Markdown passed in.
The resolution of `layout.backlogRoots` takes into account the not yet created directories of the future task. The call
reads the checkout's rules and writes nothing in it.

`stamp` reads the body of the written document with the same `inspectTaskBody` and the `taskEvidenceSince` rules, by the repository's thresholds, the task's `created` and
journal, and names the line and the reason on stderr with code 1; on a clean body it is silent. The time is written in any
case. With `--completed` an open task is read as the closed record it is about to become: an open
item is named before the move into `done/`. A document outside the declared backlog and a repository without `taskBodySince` and `taskEvidenceSince`
get no finding.

| reason | why it is a defect |
|---|---|
| `checkbox-outside-plan-and-acceptance` | a third list of ticks diverges from the two real ones |
| `ticked-without-evidence` | a plan `[x]` without a `done` field, an acceptance `[x]` without a `verified` field — an assertion nothing can check. A label with no text after it does not count; a field indented deeper than a nested step proves that step, not the item above it |
| `ticked-item-with-open-steps` | the item is closed over an open step |
| `open-box-in-closed-record` | a record in `done/` says "done" and "not done" at once |
| `open-box-in-fence-of-closed-record` | a record in `done/` quotes `- [ ]` inside a fenced block: the task body does not read it, but anyone searching the archive for open items reads it as an unmet criterion of this work; a foreign list is written without the item marker or moved with an address |
| `false-checkbox-evidence` | under `[x]` there is no field of its own list (or there is a label of the other list), the field is empty or wholly a placeholder of the vocabulary (a dash, `ok`, `TODO`, `n/a`, `see above`, invisible characters), or an outcome line of the vocabulary stands under the tick (a `moved`/`rejected` line indented or at the start of the field); applies from `rules.taskEvidenceSince` (details below) |
| `evidence-paths-exist` | a file or test path in backticks in an evidence field is neither in the tree nor in the Git history (`git log -1 -- <path>` with a bounded runner): a path removed by the work is lawful because the history holds it, and the words around the path are not read; a backlog task path is looked up by name in any stage; in a paired private workspace with `source` the `backlogRoots` are checked, and those private subdirectories `evidence`/`research`/`decisions`/`outbox` under `source.documentationRoot` that exist in it, and any other path is looked for in the source checkout and then in the workspace itself, whose own scripts and tests bear the same folder names; in a closed `done/` record the finding goes to `unsettleable`; applies from `rules.taskEvidenceSince` |
| `broken-transfer-target` | a `- Moved:` line (the `moved` outcome) names no target `.md` after `→`, refers to a missing/the same file, or the target file contains neither a reference to the source task nor the transferred condition; the target is the first arrow followed by `.md` before the next arrow; the condition is recognized by a back reference, by a code name of six characters or more, or by two shared terms; applies from `rules.taskEvidenceSince` |
| `copy-paste-evidence` | three or more closed acceptance items of one card have a byte-identical `verified` text; applies from `rules.taskEvidenceSince` |
| `done-without-closed-boxes` | a closed card in `done/` has no outcome (`closedRecordHasOutcome`): neither a closed `[x]` in the plan or the acceptance, nor a `moved` / `rejected` line; the hint names the heading under which ticks stand outside the two lists; applies from `rules.taskEvidenceSince` |
| `edited-after-completed` | a non-blocking warning (`warnings`): a code file from the `done` field of a closed task in `done/`, changed in the working tree, has an `mtime` later than the minute of its `completed`; applies from `rules.taskEvidenceSince` |
| `wip-limit-exceeded` | applies only with a declared `rules.maxInProgressPerAddress`: one implementer holds more tasks in `in-progress/` than declared — one finding per implementer listing the tasks over the limit; an implementer is a session, known by its permanent id where the address has one: a subagent marker `<address>/<worker>` counts as a separate implementer only under declared delegation (`part-of` to an active task of the parent session or a shared `pipeline` with its `order: 0`), otherwise the task counts towards the parent; one active umbrella task of a coordinator with live child tasks of other implementers does not take the sequential slot, and neither does a task whose open items all wait for a run (`checked-by`) |

The meaning of evidence prose is not read. A placeholder is only a whole field equal to a word of the
vocabulary's `placeholders` (after stripping backticks, invisible characters and trailing punctuation), or a
field of punctuation alone. "Not done" is expressed by structure: an outcome line of the vocabulary
(`- Moved: … → <task>.md`, `- Rejected: … — <reason>` in the `en` vocabulary) without a tick; such a line under a tick or
at the start of its field is a refusal. A boundary named after the evidence, a measured zero, a description of a bug before
the fix and a quotation of code are ordinary evidence prose. A transfer condition is recognized in the target by a back reference,
a code name or two shared terms; a word is compared by its stem the same way in any script
(two letters shorter from six, one from five), and the stop words are the vocabulary's `transferStopWords`. A code span
is found by a linear parse per CommonMark (`task-body-code-spans.ts`).

The threshold `rules.implementedRoleSince` requires an outcome of a `done/` task with `role: implemented` — a closed `[x]` or an outcome line of the vocabulary (otherwise `implemented-without-work`). On a lawful return from `in-progress/` to `planned/` with `0` closed `[x]` because of an external pause, the `implemented` entry is not refused in the backlog check if the header holds a valid machine blocker (`waiting-on`, `depends-on` or `release-requirements`); appending `role: implemented` directly through `stamp` in `inbox`/`planned` stays forbidden.

The optional threshold `rules.participantModelRequiredSince` (in addition to `rules.participantIdentitySince`) requires a non-empty exact runtime name in `model` of new AI rows of `participants`; entries before the threshold keep the explicit unknown `model: ''`.

The shape applies from the hour the repository declared in `rules.taskBodySince`. It is owed by a task
whose `created` or any entry of the `participants` journal is not earlier than the threshold: a task written before
the rule and taken into work after it falls under it. A record written wholly earlier gets
neither a finding nor a mark from these rules — it is closed in the words of its time. A repository without a threshold
has not adopted the shape.

## Corpus

The grammar as data lives in `packages/sdk/quality/test/fixtures/backlog-conformance.ts` and
`task-relations-conformance.ts`: this is the repository's test corpus, not a package export (no
consumer imported or copied it; a reader that needs the grammar takes
`stitchdevkit/quality/backlog/browser`). The expected side is written by hand;
one generated by the parser would pin the parser's agreement with itself, and a defect would travel to the
second reader as a specification.

## Epoch journals — a neighbouring mode

`devkit quality epochs [root]` checks the journals of `docs/epochs/` with the same parse the
other journal readers use (`stitchdevkit/primitives`), and adds the one
rule that needs the repository around it: a task named in a slice of the active journal exists in
one of the backlog's stages (the reference is parsed by this contract's grammar; a task of another
repository is counted but not resolved). `--due` prints JSON and answers with an exit code: `0` — the deadline
has not come, `10` — it is time, `2` — the journal cannot be read. The journal format and the epoch commands are described in
[epochs.md](./epochs.md).

## How the reference was ported

The port was compared with the reference gate on seven real backlogs **before** any copy was removed, and
what was compared was the sets of violating places, not their counts: the counts diverged where one
line carries three references, and that is a difference of granularity, not of verdict.

Two defects were found only that way, and neither could have been found in the repository the code came from:
a quoted `related:` value was split at a comma inside a phrase, and a stage reference in prose
that cannot be repaired was not reported at all — the check saw every violation it could
repair and none of those it could not.

A defect of the reference itself turned up too: its regexp requires `^` or `/` before the stage, so
it lets `related: done/name.md` without the `docs/backlog/` prefix through. Two such references lived invisibly in one
of the backlogs.

Agreement on a sample where divergence was impossible does not count as evidence and is not
counted.


## Immutable history and exact raw artifacts

In the canonical `done/` missing participant roles stay in `unsettleable`:
the check keeps the observation and does not demand inventing past authorship. The same gap
in an active task stays an actionable finding. `completed`, stage agreement,
open items, damaged YAML and other lifecycle violations stay strict.
The raw identity audit keeps showing the original participant violations, the archive included;
a green ordinary backlog verdict does not declare a historical signature correct.
`inspectDeclaredRequirements` checks that historical role observations fire together
with the current findings; the absence of an observation on a control input stays a refusal.

A repository declares `rules.rawArtifactRegistry` in `.passport.json` or passes
`--raw-artifact-registry <repository-relative-json>` to the `backlog` mode. The public contract
in `stitchdevkit/quality/policy` (`RawArtifactRegistrySchema` / `RegisteredRawArtifactSchema`) describes `schemaVersion: 1`, optional
directories `roots` (belonging to external content checks, `validate:content`) and `files`
with exact `path` and `sha256`. The boundary is drawn apart on purpose: `validate:content` may rely on
`roots`, while `backlog` never grants directories exemptions and checks only the exact
`files` entries; if the registry declares `roots`, the `backlog` report prints their number explicitly
(`rawArtifactRegistryRootsIgnored`), so that the boundary does not look like a silent breakage.

```json
{
  "rules": { "rawArtifactRegistry": "data/content-artifacts.json" }
}
```

Each registered file must be an ordinary `.md` in the immediate set
`<declared-documentation-root>/sources/<name>.md` or
`<declared-documentation-root>/sources/<slug>/<name>.md`, outside the backlog (`<declared-documentation-root>/evidence/` is reserved for version 3 task evidence manifests checked by `devkit quality evidence` and is refused here). The check rejects
duplicates, traversal, wildcards, a symlink of the file or of a parent, a missing file and a mismatched
SHA-256 before giving a result. All entries are checked, even outside the actual markdown scan;
the registry adds no right to read new documentation roots. A repeated read of the bytes
during the scan must match the checked bytes. For an exact raw artifact the report
holds `registered-raw-artifact` in `unsettleable`, proposes no repair and does not parse
the sealed quotation as live documentation. A neighbouring authored document is checked in full.
`--write` keeps the raw bytes; a malformed registry ends the CLI with code 2.

A verbatim record nobody may edit is sealed by the registry. A fenced block
does not check stage paths in prose, but it serves examples and the documentation of the rule itself and
seals nothing. A `>` blockquote and the word "verbatim" in the header are no exception: `>` is
markup, notes and callouts are written in it too, and a statement in the header does not fix the bytes.
So `stage-in-reference` in the prose of a document outside the backlog names the path to the seal:
`sources/<name>.md` (or `sources/<slug>/<name>.md`) under the file's nearest expanded documentation root, outside all backlog
roots. The bytes are moved there unchanged, and the path with its exact `sha256` is written into the registry.
A file under a backlog root (a task, an outbox parcel, a README) gets no such hint: it is never
a raw artifact.

A consumer with a registry of its own keeps its owning semantics and uses this schema
for the shared exact file+SHA entry. Turning the backlog contract on needs a published version
with the new field, then an explicit declaration of the path. There is no automatic change of foreign registries or of
append-only historical journals.

## Exact acceptance of historical unknowns

`rules.ownerAcceptedHistory` binds the basename of a canonical task, the SHA256 of all its bytes,
`missing-required-participant-role`/`authored`, the owner, `acceptedAt`, the reason and local
SHA256-bound decision evidence. One entry removes exactly one matched finding after the ordinary
check. An ambiguous name, a missing or changed file, a symlink, an impossible date,
a future decision and a task not proven to precede the decision are refused. A date-only `created`
has a conservative upper bound of the day at UTC−12. A change of the task, lifecycle included, requires
an updated exact decision. An entry without a matched authored finding is refused as well.

`rawFindings` keeps the original actionable and archive findings. `ownerAcceptedHistory` holds
the accepted findings together with the decisions, and `findings` defines the remaining work. An accepted
unknown enters `outsideFindings` and `authorlessJournals`; the text and JSON reports show it
explicitly. Other roles/rules stay in force, no author is invented and the raw corpus is not
rewritten. The authority is the repository owner's declaration; SHA256 certifies that the
bytes match, not a person's identity. The public schema and an example are in the quality README.


## The run that checks a task

`checked-by` is a list of runs, each with `run`, optional `project` and `parts`, `items`, `since` with its seconds, and
`passed` or `failed` once the run has answered (`TaskCheckSchema`). An entry that cannot be read is refused as
`task-check-invalid`. `devkit task check` writes the field and the run itself answers in it
([task-cards.md](./task-cards.md#written-checked-delivered)).

## The task waiting contract

The `waiting-on` grammar belongs to the public `stitchdevkit/quality/backlog/browser`.
`TaskWaitingOnSchema` is the strict schema of an element, and `readTaskWaitingOn` reads YAML frontmatter
without Markdown fences. Admissible are who `owner | session | event | task`, a non-empty what after
trim of up to 300 characters, and optional string address/detail/since/recorded/until; detail up to 1000.
Missing fields are not materialized. The check adds no format requirements for dates and addresses.

The result tells absent, valid and invalid apart. Accepted keeps the original index/value,
rejected keeps index/raw/issues. Errors of the whole document are in errors. The presence of an error
blocks readiness regardless of the number of correct elements. Raw is the original YAML text,
not an object: the diagnostics are serialized for alias/cyclic inputs too. Parser positions start
at one inside the header passed in; the backlog adapter adds the opening Markdown fence.
The corpus `TASK_WAITING_ON_CONFORMANCE` in `stitchdevkit/quality/backlog/browser` is one for public readers and for writers' admission.

The new backlog lane reads the original bytes before automatic formatting. A closed archive
enters unsettleable and is not rewritten. The on-disk stampDocument, appendParticipant and
replaceInspectedBacklogFile check the original and the resulting header before the temporary file. So
an invalid wait cannot be saved again by a side edit of the time, the signature or the order of
fields; the author fixes the dependency by its meaning. Handing over tasks remains the responsibility
of the consumer that plugs in the published public contract.

### The owner is no witness

An open acceptance item may not say that the owner has seen, tried or liked the result, and a wait may not last
until the owner does. Nobody else can close such an item, and the task stands open with every check green. It is
refused as `owner-as-witness` in `inbox`, `planned` and `in-progress`, and by `devkit task new` and `devkit task hold`.

| Refused | Left alone |
|---|---|
| `- [ ] The owner has tried it on the phone.` | `- [ ] The owner sees who holds the phone.`, which tells what the product does |
| `who: event`, `what: Ann is happy with it` | `who: owner`, `what: the password of the signing key` |

Write what is checked and by what. Wait for the owner for what nobody else can do, and name that act.

The words come from the vocabulary (`ownerWitness` in a declared one; without it nothing is refused). The names come
from `names` of the owner file, beside its `timeZone`:

```json
{ "schema": "devkit-owner/v1", "timeZone": "Europe/Berlin", "names": ["Ann"] }
```

A machine without `names` knows only the general word, so it may pass an item that another machine refuses.

## Local debt ratchet and external relation visibility

`BacklogContractReport` separates local non-actionable debt (`outsideFindings`: `unsettleable`,
`warnings`, `ownerAcceptedHistory` and `unexaminedProseInClosedRecords`) from valid cross-repository
edges outside a single checkout's complete repository catalog (`externalRelations`). Receiving a
cross-repository handoff therefore increases `externalRelations` without inflating `outsideFindings`.

When `.passport.json` declares a paired `source.repositoryId`, product-keyed task references
(`<sourceRepository>:<task>.md`) resolve locally against the private working repository's canonical
backlog instead of remaining unresolved, and missing targets surface as `unknown-relation-target`.

`stitchdevkit/quality/backlog` exports `BacklogDebtCeilingSchema`, `BacklogDebtMeasuredSchema`,
`BacklogRatchetVerdictSchema`, `measureBacklogDebt` and `evaluateBacklogRatchet` so a repository can
enforce declarative per-category ceilings on local debt in one inspection pass without copying tasks
into temporary directories.

## Work-item release requirements

`stitchdevkit/quality/requirements` accepts three forms in `release-requirements`:

1. Exact published version (`version`).
2. Byte-bound accepted implementation (`requires: task-result` with `result: { task, implementationId }`).
3. Work-item publication (`requires: work-item` with `workItem: { kind: 'work-item', id }` or `{ kind: 'task-address', address }` and optional `after`).

`readTaskResultPublicationPage()` projects `resolved` entries of `releaseIntent.workItems` from
terminal `verified` publication events into `publications[].workItems` (excluding `open`/`unknown`
items and non-terminal or unverified runs). `resolveReleaseRequirements()` satisfies a
`requires: work-item` requirement when a verified publication for the declared `(project, registry,
package)` carries that work item in `workItems` or in a verified `taskResults` proof (and satisfies
`after` when present), keeping the edge in `waiting` until publication is verified.
