# stitchdevkit/quality

Strict reusable Biome, GritQL and semantic policy for TypeScript consumers.

`stitchdevkit/quality/backlog/browser` (also re-exported from `stitchdevkit/quality/backlog`) resolves task relation graphs using indexes by
repository and basename or full relative path. Membership cycle checks use iterative
strongly connected components. Indexing and graph traversal take O(documents + relations)
work, with no recursive call-depth limit. Duplicate targets remain ambiguous; an incomplete
repository remains unresolved even when the supplied catalog happens to contain a match.
Edges and issues retain their input order and exact source positions.
Typed `related` entries accept optional `kind: "task" | "document"` to select one
kind when a task and a document share a basename. Omitting it preserves ambiguity;
same-kind duplicates remain ambiguous. Repository-qualified references use the same
rule, and incomplete catalogs retain the selected kind in `unresolved`.

`stitchdevkit/quality/backlog/browser` (and `stitchdevkit/quality/backlog`) exports `ParticipantModelSchema`, the model
contract used by participant writers and audits. Consumer ingress uses this same schema:
an exact runtime name is known, `""` is explicitly unknown, and absent/null values or
placeholder prose are refused. No defaults or inference supply a model.
`participantModelStateOf` distinguishes `known`, `unknown`, and `absent` (`undefined`);
other invalid inputs throw. An absent state does not satisfy the required AI model field.
Consumers replace local unknown-model spellings with the canonical empty string for new
records, preserve source provenance and leave append-only historical journals intact.

`stitchdevkit/quality/policy` exports `inspectRepositoryContent`,
`verifyRepositoryContentReceipt`, `derivePrivateSourceNames`, `findPairedSourceCheckout`, and
`inspectClientSourceNames`; the passport they read comes from
`stitchdevkit/quality/passport`, whose browser-safe schema and types also live in
`stitchdevkit/quality/backlog/browser`. Private workspaces run `devkit quality client-source-names`
to scan their paired client source checkout (or explicit client-relative paths) for private
repository keys, `<repo>/<top>` paths, and dated document names without printing the derived list
on clean runs or writing into the client tree.
A repository states its identity, role, documentation roots, classified surfaces and the sites its
product answers on in its passport, `.passport.json`; a checkout still carrying a superseded name
is refused by name rather than defaulted. The read API
returns independent content, layout, identity, build, history/publication and backup observations;
it never builds or publishes. Build/history/backup stay unknown without matching trusted caller
attestations. This subpath is included in the single `stitchdevkit` installation.
Callers that own larger retained repository content may pass a bounded `budget` with
`entries`, `bytes` and `milliseconds`; every effective limit is recorded in the receipt and
replayed by verification. Defaults and hard ceilings are exported as
`REPOSITORY_INSPECTION_LIMITS` and `REPOSITORY_INSPECTION_MAXIMUMS`.

```json
{
  "extends": [
    "stitchdevkit/quality/biome",
    "stitchdevkit/quality/biome-tailwind"
  ]
}
```

`stitchdevkit/quality/biome` is the strict profile. Repositories that need to adopt the
mandatory structural baseline before paying down unrelated historical debt extend
`stitchdevkit/quality/biome-core` and declare `rules.biomeProfile: "core"` in
`.passport.json`. Core owns import ordering, unused code and the correctness baseline; those
rules cannot be disabled locally. A strict repository declares `"strict"` and keeps extending
`stitchdevkit/quality/biome`.

Both profiles accept every Biome 2.6 patch (`~2.6.2`), are proved on the latest one, and disable
the Markdown formatter. They name no `$schema`: the project's Biome reads them through `extends`,
and a schema URL pinned to one release would print a version mismatch on every later patch. Markdown keeps
its authored table spacing, paragraph breaks, YAML metadata and fenced examples.
Frontmatter parsing stays enabled, and Markdown lint is independent of formatting.
Formatting of TypeScript and other supported source languages remains enabled.

```bash
devkit quality policy-profile packages
```

`policy-profile` is read-only unless `--write` is supplied. It names the rules added by the
next profile, the current violation count and every affected file. To finish a core-to-strict
migration, extend `stitchdevkit/quality/biome`, change the passport profile to `strict`, then
delete local copies of core rules such as `useImportsFirst`; `devkit quality policy`
refuses a declared profile that the resolved config does not run.

### Connecting a profile

```bash
devkit quality connect          # the declared profile, or strict when none is declared
devkit quality connect core
```

`connect` writes `rules.biomeProfile` into `.passport.json`, adds the preset, every rule of the package
and `restricted-imports.json` to `biome.json` (created when there is none), writes the rules that depend
on the project's boundaries and answers as `policy` does. The project's own `files`, `overrides`, presets
and plugins stay as they are. Run again after an update, it adds the rules the new version brought, and
with nothing to add it writes nothing.

`check` refuses a repository that declares no profile, because without one no lint rule reads the
code and a green answer would say otherwise. A repository that wants none says why:

```json
{ "rules": { "noBiomeProfile": "generated code only; the generator is checked in its own repository" } }
```

`check` also names every step it passed over and the reason, and `devkit doctor` has a line of its own
for the profile (`code-rules`).

The optional Tailwind preset enables only Tailwind parsing. Consumers choose exported
plugins explicitly and keep technology-specific paths and narrow overrides in their
own config. The `devkit quality` CLI judges the tree on the spot and stores no report: `check`
runs the policy, Biome, the search for folders with TypeScript that `rules.scan` does not declare
([quality-adoption.md](../../../docs/architecture/quality-adoption.md#every-folder-with-source-is-declared)), the
semantic scan over `rules.scan.roots`, the TypeScript coverage of those roots, the import boundary and, when the passport declares its roots, the backlog.

The TypeScript coverage step asks the project's own compiler (`node_modules/.bin/tsc -p <config>
--listFilesOnly`) which files each `tsconfig.json` typechecks: every config between a file under the
scan roots and the repository root, and the configs they reference. A `.ts`/`.tsx` file no config
lists is refused by name — Bun runs it with its types erased, and the editor reads it without its
runtime's types. A config the compiler refuses credits nothing, and TypeScript under the roots
without `typescript` installed is refused.

```bash
devkit quality check
devkit quality check --fresh    # read every file again
devkit quality scan packages/backend/src packages/frontend/src
devkit quality policy --write   # remove the values that repeat the Biome preset
```

The CLI also carries the document tools a repository would otherwise reimplement. A
backlog document's time fields are written by the command rather than by hand — the
clock is read inside it, so there is nowhere for a number to be typed — and a handed-over
task is asked where its result goes.

```bash
devkit quality stamp docs/backlog/in-progress/a-task.md
devkit quality stamp --completed docs/backlog/done/a-task.md
devkit quality reply-to docs/backlog/done/a-task.md
```

`stamp` refuses rather than guesses: a repeated frontmatter key, a document with no
header, a zone that states no numeric offset. It touches the header and never the prose.

The zone of a stamp is declared, never compiled in, and found for each document in this order:

1. `rules.documentTimeZone` in the passport that governs the document, found by walking up from
   the document (its real path), not from the directory the command runs in. A repository
   declares it when its corpus keeps a convention of its own rather than the place of whoever
   writes it.
2. The owner file of the account that runs the command:
   `$XDG_CONFIG_HOME/devkit/owner.json`, or `$HOME/.config/devkit/owner.json` when
   `XDG_CONFIG_HOME` is unset or relative, on every platform. It holds
   `{ "schema": "devkit-owner/v1", "timeZone": "<IANA zone>" }`; other keys are passed over. `names` lists what
   tasks call the owner ([The owner is no witness](../../../docs/architecture/backlog-contract.md#the-owner-is-no-witness)).
   A move of the owner is an edit of this one file. DevKit reads it and never writes it.
3. The zone of the system the command runs on. Its line says so and names the owner file it
   looked for, so a server in UTC that stamps for somebody elsewhere shows it at once.

A declared zone this runtime cannot read is refused where it is declared and never falls through
to the next source: the passport is refused as `.passport.json in <root> is not a repository
declaration: rules.documentTimeZone: …`, the owner file as `document-stamp-owner-file-invalid:
<path>: <reason>` (not readable JSON, the wrong shape, an unreadable zone, a file that cannot be
read), and a system that names no readable zone as `document-stamp-zone-undeclared: …`, which
names the passport field and the owner file. The document is not touched. Each line of `stamp` names the zone and its source
(`… = 2026-01-15 12:00 +08:00 · Australia/Perth from owner file /…/owner.json`), so a stale
owner file on one machine shows in its first stamp. The offset is read at the stamped moment, so
a zone with summer time gives each stamp the offset of its own date.

A task that owes the body form (`rules.taskBodySince`) or mechanical evidence checks
(`rules.taskEvidenceSince`) is read after it is stamped: a body the
backlog check would refuse is named by line and reason on stderr and the exit code is 1, while a
clean body prints nothing more. The time is written either way. `--completed` reads an open
task as the closed record it is about to become, so an open box is named before the file moves
to `done/`. A box belongs to the section of the nearest `##` above it, so one under a `###` in
the plan is a plan item.

`stitchdevkit/quality/backlog/browser` is a browser-safe Zod contract. It exports
`TaskCategorySchema`, the `TaskCategory` type, `TASK_CATEGORIES` and
`TASK_CATEGORY_REPLACEMENTS`. Choose `bug` to restore a contract or diagnose a suspected
defect, `feature` for a new capability, `improvement` for better existing behavior or code,
`research` for an answer without an implementation promise, and `ops` for changing a live
system or device without changing repository code. A compound task takes its main result's
category or is split. An idea's maturity belongs to its stage rather than the category.

Backlog checks validate present top-level YAML category values in `inbox`, `planned`,
`in-progress` and `icebox`; `done` is excluded. Every open task opens with `title` and
`description`, at most 250 characters in the last one, and carries `created`, `updated`,
`participants`, `category` and `priority`, even without a passport
([what every task carries](../../../docs/architecture/backlog-contract.md#what-every-task-carries)).
A project declares in `rules.requiredFields` only what it adds: an entry that repeats the suite is
refused, and `backlog --write` removes it. An optional nonempty `reason` explains the entry
in both the text and JSON report. An empty list does not disable the suite requirements.
`created` (the default basis of an explicit declaration) asks work written from its threshold;
`updated` asks every unclosed task edited from its threshold. A task without a readable date
cannot prove an exemption. The finding names the vocabulary, `--write` never chooses a missing
value, and the report prints every effective threshold and basis. The default header order
places `category` after `order`, before `tags`.
`backlog --write` safely replaces `fix` with `bug`; it does not infer `idea`, unknown strings
or other YAML types, and it preserves other parsed header data.

`devkit doctor --backlogs <project-root...> [--json]` inventories missing category and
priority across explicit roots using their declared backlog layouts. Projects are ranked by
affected tasks; counts include old unedited tasks before their next edit and icebox, excluding
done. JSON schema is `backlog-classification/v1`; each project has task and missing-field
counts, or `status: unavailable`, `counts: null` and a reason if the input cannot be read.
Missing fields alone exit 0, incomplete reading exits 1. This mode is read-only and does not
require an adoption receipt.

Task files must sit directly in one of the five canonical stage folders. Invalid locations
report `unknown-stage-folder` and are never rewritten by backlog repair. Every Markdown file
under `<backlogRoot>/outbox/` is refused as `outbox-canonical-path` (a folder holding none is
passed over, since Git keeps no empty folder); canonical transfer drafts live under
`<documentationRoot>/outbox/<recipient>/<slug>.md`. README files and canonical outbox subtrees
are documents outside task counts and cannot be `part-of` targets; canonical outbox task drafts
(`outbox/<recipient>/<slug>.md` under a documentation root) may declare an outgoing `part-of`
relation to an existing task. Drafts and Markdown notes under `<documentationRoot>/outbox/<recipient>/` for
`public-source` or `client-source` recipients (declared via `rules.outboxRecipientPolicies`,
draft-only frontmatter `recipient-policy` — prefer `rules.outboxRecipientPolicies` and omit
`recipient-policy` after moving a task into the recipient's backlog — repository policy,
or paired `source`) are checked for private references and participant routing metadata
(`outbox-private-reference`; a misspelled `recipient-policy` fails with
`invalid-outbox-recipient-policy`), and both participant identity audit and `stamp --participant`
apply that external visibility policy to those drafts.

Declare `rules.maxInProgressPerAddress` to bound active `in-progress/` tasks per executor
(`wip-limit-exceeded`, one finding per executor naming the tasks over the limit); without the
declaration the rule does not run. An executor is a session, known by its permanent id where the address has one: a task signed under a subagent
marker `<address>/<worker>` counts as its own executor only when the parent session declared the
delegation (`part-of` an active task the parent holds, or a shared `pipeline` with the parent's
`order: 0` task), and toward the parent otherwise. One active coordinator umbrella task with live
child tasks on other executors does not consume a sequential slot.

Declare `rules.taskEvidenceSince` to enable mechanical checkbox and transfer evidence checks for
tasks created or touched from that hour (an older record that receives a journal row after it is
judged whole): `false-checkbox-evidence`, `evidence-paths-exist`, `broken-transfer-target`,
`copy-paste-evidence`, `done-without-closed-boxes`, and non-blocking working-tree
`edited-after-completed` warnings. What evidence prose means is never read: a placeholder is the
whole field equal to a stock word of the vocabulary (`ok`, `TODO`, `n/a`) or punctuation alone, and
work not done is written structurally, as a moved or rejected line of the vocabulary without a box —
such a line under a tick, or opening its field, is refused. A cited path is lawful when the tree or
the repository's Git history holds it (a path the work removed), a backlog task path resolves by name
in any stage, and a missing path in a closed `done/` record is reported as not settleable rather than
counted.

### The vocabulary of markup

The readers speak canonical keys (`plan`, `acceptance`, `done`, `verified`, `otherwise`, `rollout`,
`moved`, `rejected`, journal `slice`, `audit`, `epochSummary`, `epochReleases`) and take the words from
the vocabulary `.passport.json` declares as `rules.vocabulary`: a ready one (`"en"`, `"zh"`, `"ru"`, shipped as
data in `quality/src/locales/`) or an object of labels for a language of its own.
`stitchdevkit/quality/backlog/browser` resolves a declaration (`documentVocabulary`), and
`parseTaskBody(text, vocabulary)` and `parseEpochJournal(text, file, vocabulary)` read in it. Labels and
headings are compared NFC-normalized, and a label's colon is `:` or the full-width `：`. A repository
whose rules read task bodies (`taskBodySince`, `taskEvidenceSince`, `implementedRoleSince`) and which
declares no vocabulary is refused once, `vocabulary-undeclared` on `.passport.json`: with the exact
line when every label of its tasks belongs to one ready vocabulary (`backlog --write` adds it), with
the ready vocabularies otherwise. Refusals keep an English frame and quote the task's own labels.

`rules.rawArtifactRegistry` shares the JSON file shape (`schemaVersion: 1`, optional `roots` and
`files`) with consumer content validators (`RawArtifactRegistrySchema` / `RegisteredRawArtifactSchema` in `stitchdevkit/quality/policy`).
Directory `roots` belong to content validation and grant no backlog exemptions: `backlog` seals
only exact SHA-256 `files` under `<documentationRoot>/sources/<name>.md` or
`<documentationRoot>/sources/<slug>/<name>.md` (`<documentationRoot>/evidence/` is reserved for
version 3 task evidence manifests) and reports
`rawArtifactRegistryRootsIgnored` when `roots` are present.
The former `backlogLanes` setting is refused by a repository's own check; a catalog reader
passes it over, because the repository it reads may still be on a release that declared it.
Hidden Markdown files use the same checks. A `.md` entry that is a symlink or another
non-regular file is refused as `not-a-regular-file`, and a folder under a backlog root that
holds no task is a leftover named by `unknown-stage-folder`. The same path and body checks apply to
both ordinary and participant stamp CLI modes: they write truthful time or a participant row
and then return exit code 1 for an invalid task location or body. Participant stage obligations
use the declared canonical backlog, including expanded roots, rather than a folder basename.

New participant rows use one schema from `stitchdevkit/quality/backlog/browser` (also exported from `stitchdevkit/quality/backlog`).
`participantSchema(policy)` validates persisted rows; `participantForPolicy(fields, policy, at)`
projects writer input to the repository policy. `appendParticipant` from
`stitchdevkit/quality/backlog` reads the document passport and stamps the time; it and
`stampDocument` take `environment`, the `XDG_CONFIG_HOME` and `HOME` of the caller's process the
owner file is found by, or `null` to offer none. The zone and its source come back as `zone`
(`resolveDocumentStampZone` / `describeStampZone` in `stitchdevkit/quality/backlog`).
Private AI rows require `role`, `harness`, runtime `model`, `at`, and either an evidenced
technical `address` or a known human `title`. Human rows carry `role`, `name`, and `at`, with no AI fields.
For `public-source` and `client-source`, writers remove `address`, `title` and `project`; validators
reject those fields in persisted rows. Neither path infers identity from a model family
or session name. The caller supplies the exact model from its runtime; an unknown model is
the explicit empty string `model: ''`, and a missing key or a `model:` with no value is refused
after `rules.participantIdentitySince`.

```bash
devkit quality stamp --participant '{"role":"implemented","harness":"Example Harness","model":"runtime-model.42","address":"peer:session/123","title":"Example session"}' docs/backlog/in-progress/a-task.md
devkit quality backlog . --audit-participants
```

JSON input preserves punctuation in names. Simple comma-separated `key=value` input is
also accepted; duplicate keys are refused. Without a passport policy, stamp requires
explicit `--participant-policy`; it cannot override a declared policy.

A task for another project is often written outside every repository. `stamp` runs there too, and one
command dates and signs the draft: with `--created` or `--completed` beside `--participant` the row is written
first, then the dates, by one reading of the clock.

```bash
devkit quality stamp --created --participant 'role=authored,harness=Example Harness,model=runtime-model.42,address=host-a:session-a' --project example --participant-policy own-private draft.md
```

No passport answers for such a draft, so its policy and, for a private row, its project are given by the caller.
Whatever is missing is named in one refusal, `participant-command-incomplete`, followed by the whole command
with what was given kept and the rest in angle brackets. The document is not touched.

Set `rules.participantIdentitySince` in `.passport.json` to adopt strict backlog validation.
Add `rules.participantSessionNameSince` to name a session once: from that hour a private AI row
carries `address` as a route key, `title` only when `sessionNameOf(address)` is `null` (an address
such as `host-a:app/<uuid>` names no session), and `title` beside a named address is refused.
The threshold uses each entry's `at`, falling back to document `created` for undated history,
never `updated`. `JournalEntry` preserves model, address, title, project, optional epoch `event` (`open` | `slice:<N>` | `close`) and human name.
After the threshold a private row whose `address` is not a route key
`<machine>:<session>` or `<machine>:<session>#<id>` is refused. The id is the permanent one of the session:
eight characters, a lowercase letter first, then lowercase letters and digits. `sessionNameOf` gives the name
without it, `sessionIdOf` the id or `null`, and `sessionKeyOf` what two addresses of one session share.
Machines and named sessions remain lowercase;
`app/` accepts a lowercase UUID, optionally followed by subagent marker segments,
or a case-sensitive OpenCode `ses_` ID with a non-empty
ASCII alphanumeric suffix. An OpenCode native row requires `harness: OpenCode`; another
harness with that ID, OpenCode with a UUID app ID (including a marker path), and arbitrary app IDs are refused.
UUID marker segments match `[a-z0-9][a-z0-9._-]*` and are separated by `/`.
Empty segments, `.` and `..` are refused. A marker records attribution under the parent;
it does not assert an independent native child ID or delivery address. It requires a
title under the same session-name rule and preserves all recorded fields. OpenCode
`ses_` IDs have no marker suffix.
`host-a:app/ses_a1b2C3d4` retains its exact bytes and requires the native session's title
from the session-name threshold. Validation proves the recorded shape, not session
existence or a working message route. A row is also refused when dated earlier than the
row above it; instants are compared, so mixed offsets in one journal are fine. Thread ids and
prose are not route keys: put the session name in `title`. Both rules use the entry's own `at`
against the same threshold, and `stamp --participant` refuses a bad `address` before writing.
The audit JSON (`participant-identity-audit/v1`) reports counts and per-file/entry/field
issues, including incomplete history, without modifying documents or inferring missing facts.
Exit 0 means no enforced violations, not that history is complete; exit 1 means enforced
violations, and exit 2 means unreadable or policy-unknown input. Audit refuses `--write`.

Run the normal full backlog check at intake and before changing an active task to `done`.
An enforced identity issue in a declared canonical archive is reported in `unsettleable`,
not as a request to rewrite immutable history. Its raw audit disposition, counts and strict
audit exit code remain unchanged. Missing archived roles are also immutable observations;
active missing roles and required completion, lifecycle and task-body checks
still fail in archived records. A clean normal check does not certify every historical identity.

Presentation-only header findings in an immutable closed record (field order, redundant
quotes and empty reference fields) are also named in `unsettleable`. Default repair keeps
the original bytes; an explicit passport `rules.writeStages` may authorize those repairs.
The same findings in active records still require correction. Malformed YAML, duplicate
keys and lifecycle contradictions remain failures in closed records too.

`inspectDocumentBody` from `stitchdevkit/quality/backlog` checks prepared Markdown against a checkout's
task-body contract.

```ts
import { inspectDocumentBody } from 'stitchdevkit/quality/backlog';

const findings = await inspectDocumentBody({ root: checkout, file: destination, markdown });
```

The destination may be absolute or relative to `root`. The file and its parent directories
may still be absent. Findings name a repository-relative path and a line in the supplied
Markdown. Paths outside the checkout, parent components (`..`) and symbolic links below the
checkout are refused. The call reads
the checkout's declaration and layout and leaves the checkout untouched.

`devkit quality backlog` validates optional `footprint` as a single-line JSON object:

```yaml
footprint: {"paths":["packages/domain/**","scripts/check.ts"],"ignoredFiles":"exclude-git-ignored"}
```

Consumers import the browser-safe `TaskFootprintSchema` from
`stitchdevkit/quality/backlog/browser`. The strict object requires 1–64 paths, each 1–512
characters: exact repository-relative paths or terminal directory `/**`. Absolute paths,
empty/dot/dotdot segments, backslashes, control characters, `.git` segments (case-insensitive)
and other glob syntax are rejected without normalization. `ignoredFiles` is exactly
`exclude-git-ignored`; tracked files remain in scope. Missing footprint is valid.
The validator performs no Git or filesystem mutation. Physical-checkout symlink resolution,
reservations and before/after evidence belong to the consuming runtime. A declaration is not
a sandbox, permission to commit, or proof of which actor changed a shared checkout.

`devkit quality backlog` also validates optional `release-requirements`. Every entry
must carry exact `task`, `project`, `registry`, `package` and SemVer `version` coordinates,
and `task` must already be an exact `depends-on` or declared legacy `blocked-by` edge.
The field strengthens a dependency with publication identity; it never creates an implicit edge.

Use the same reader in browser, server and worker code:

```ts
import { readReleaseRequirements } from 'stitchdevkit/quality/requirements';

const result = readReleaseRequirements(`
depends-on: acme/library:2026-09-01-feature.md
release-requirements:
  - task: acme/library:2026-09-01-feature.md
    project: library
    registry: npm
    package: '@acme/library'
    version: 2.0.0
`);
```

Input is YAML frontmatter **without Markdown fences**, not a Markdown document or a file
path. `readReleaseRequirements(frontmatter: string): ReleaseRequirementsResult` returns
`{status: 'absent'}`, `{status: 'valid', requirements}` or `{status: 'invalid', issues}`.
Each issue contains `reason`, `field`, `line`, `column`, `message`; positions are one-based
within that input (add one line for an opening Markdown fence). Invalid input never returns
partial usable coordinates. Malformed YAML is invalid, not absent.

The entrypoint also exports `ReleaseRequirementSchema`, `ReleaseRequirementsIssueSchema`,
`ReleaseRequirementsResultSchema` and their inferred types. YAML 1.2 block/flow syntax,
quoted scalars and comments have the same meaning in all consumers. Duplicate keys,
unresolved aliases and unknown tags fail explicitly; alias expansion is bounded.
`depends-on` and `blocked-by` accept a string or string sequence; comma/semicolon tokens
are split by the shared backlog-reference grammar. No repository/package-name inference
creates an edge. Exact SemVer includes prerelease/build metadata, not ranges, tags or
numeric prerelease identifiers with leading zeros.

`stitchdevkit/quality/requirements` also exports
`RELEASE_REQUIREMENTS_CONFORMANCE` with synthetic input/expected cases for consumer tests.
Both exports are browser-safe and perform no filesystem or Git operations. The YAML parser
is a declared package dependency; consumers do not need Bun or Node globals.

`check` is strictly read-only. Stale evidence fails with the canonical explicit
`update` command; CI, rehearsal and deploy never refresh it implicitly.

Preset and plugin files contain no consumer identities, paths, URLs or deployment
topology. Distribution happens only as part of one StitchDevKit release suite.

## Runtime

`devkit quality` is a Bun command. The library entries are ES modules that load and run
under Node 24 as well as Bun: every `stitchdevkit/quality` module subpath imports, and
`createQualityReport` and `verifyQualityReport` produce the same digests under both runtimes
(the default package root is the installed one, taken from `import.meta.url`). The readers
that parse Markdown frontmatter or read files through Bun built-ins — `Bun.YAML`, `Bun.file`,
`Bun.Glob` in the backlog, document-stamp and research-contract modules — need Bun.

## A check does not read unchanged files again

`devkit quality check` remembers what it found nothing in, and the next check reads what changed since. It says so
in the step: `nothing changed since 2026-12-30 01:01Z, when it was clean`, or
`3 changed file(s) read; 4675 were clean before`.

| Step | Answered from the memory while these are the same |
|---|---|
| `biome`, whole | every file of the tree, the version of Biome, its configuration with what it takes from packages, the installed packages |
| `biome`, a file | the file itself, the version of Biome, the configuration, every `package.json`, `tsconfig*.json`, `.gitignore` and `.editorconfig` |
| `semantic quality`, a file | the file itself, every `package.json`, `rules.strictSignals` of the passport |
| `semantic quality`, rules that judge a module by the others | every file of the tree, the installed packages, the code and JSON files Git ignores |
| `typescript coverage`, `import boundary` | the same |

- The code of DevKit belongs to each of them, by its content: a build of the working tree under the number of a
  release starts an empty memory.
- Only a clean answer is kept. As soon as Biome says a word about the changed files, it is run over everything, and
  what it says then is what the check says.
- Rules that read other files than the one they judge, such as `noImportCycles`, are asked of the whole tree each
  time something changed. Biome itself names them. Where a comment may silence such a rule, where an override turns on
  a whole domain or where more than half of the files changed, Biome reads everything.
- A file that asked another module for a type is read each time, and so is a file with a finding.
- Files that changed while a step was reading them: what it found is not kept.
- The dependency pins, the policy, the diff against `HEAD`, the names of the owner and the documents are read each time.

The memory lies in the cache folder of the account (`~/.cache/stitchdevkit/quality-check` on Linux), one folder for
each repository, and is dropped after a month without a check. A stage of a gate has a home folder of its own, so it
starts with an empty one.

## Folders called like build output

In a repository, output is what Git ignores. A folder with files of Git is read under any name: `src/build/`, `vendor/` and a committed `dist/` are source like the rest. New files that Git does not ignore count too, so a check before the first commit says the same as one after it. Only `node_modules` and `generated` are never read by the rules of the code.

The names `build`, `dist`, `.next` and `vendor` decide only in a tree without Git.

`devkit quality owner-leaks` says what it did not read: lock files, source maps, files over 8 MiB, and of the files you name also binaries and links. `--json` has them all in `unread`, each with `file` and `why`.

## Rule links

`devkit quality about` says whether `.passport.json` describes the project in one line (`about.description`)
and whether GitHub describes the repository in the same words; two texts end it with exit 1 and both of
them, and an unanswered question with exit 2. Without the section it offers the `description` of
`docs/VISION.md`, and so does `devkit quality check`, which asks no network and refuses nothing for it
([passport.md](../../../docs/architecture/passport.md#about--what-the-project-is-in-one-line)).

`devkit quality rule-links [root]` reads `layout.ruleFiles` from `.passport.json` — `{ "files": ["CLAUDE.md"], "linkRoots": ["docs", "src"] }` — and requires every path a rule file quotes in backticks under one of the roots to exist. A dead one is `rule-link-missing` with its file and line; a declared rule file that is gone is `rule-file-missing`. A span with a space, `*`, `<…>`, `{…}` or `$` is a template or a command, not a path; a `:line` or `#anchor` suffix names a place inside the file. A repository that declares no rule files exits 2, so a check with nothing to read is not mistaken for a clean one.

## Unused dependencies

`devkit quality unused-deps [workspace]` reports, for each package under `packages/`, the dependencies nothing references: no import, no command the dependency installs (its `bin`, read from the installed manifest) run from a script of the package or of the root, and no mention in a script or a root config. A dependency only the workspace root imports is listed as declared in the wrong package rather than as unused.

## Workspace package versions

`devkit quality workspace-versions [root]` (also run automatically inside `devkit quality check` for any repository with root `workspaces`) enforces a single product version across a monorepo: a private workspace subpackage (`"private": true`) declaring `"version"` fails the gate with its exact `package.json` path unless declared in `.passport.json` under `rules.workspaceVersions.allow` as `{ "path": "packages/cli", "reason": "..." }`. Stale allowlist entries matching no versioned workspace package also fail. A subpackage that is not private may carry `"version"` without an allowlist entry only when that version is the root's (it is the product) or it declares `publishConfig` (it is published on its own); any other versioned subpackage fails, `exports` notwithstanding. Members are read from the root's `workspaces`, so a member under `build/` or `dist/` is checked too.

## Legacy Zod forms

`no-legacy-zod-api` runs in the shared semantic scanner (`quality check` / `scan`). It resolves Zod imports, lexical shadowing, immutable local schema/factory aliases and supported schema-returning chains before reporting these classic API forms:

| Rejected | Write instead |
|---|---|
| `z.nativeEnum(E)` | `z.enum(E)` |
| `z.string().email()`, `.url()`, `.uuid()`, `.jwt()`, `.emoji()`, `.guid()`, `.nanoid()`, `.cuid2()`, `.ulid()`, `.base64()`, `.base64url()`, `.xid()`, `.ksuid()`, `.ipv4()`, `.ipv6()`, `.cidrv4()`, `.cidrv6()`, `.e164()` | the top-level `z.email()`, `z.url()`, … of the same name |
| `z.string().uuidv4()`, `.uuidv6()`, `.uuidv7()` | `z.uuidv4()`, `z.uuidv6()`, `z.uuidv7()` |
| `z.string().cuid()` | `z.cuid()`: a CUID v1 stays v1 (a Prisma `@default(cuid())` id is one); `z.cuid()` itself is current Zod 4 API, and moving to `z.cuid2()` is a change of id format, not of API |
| `z.string().datetime()`, `.date()`, `.time()`, `.duration()` | `z.iso.datetime()`, `z.iso.date()`, `z.iso.time()`, `z.iso.duration()` |
| `.passthrough()` | `.loose()` or `z.looseObject()` |
| `.merge(other)` | `.extend(other.shape)` |
| `.safe()` | `.int()` alone: it already refuses unsafe integers |
| `.finite()` | nothing: `z.number()` refuses infinite values |
| `.removeDefault()`, `.removeCatch()` | `.unwrap()` |
| `.isOptional()`, `.isNullable()` | `schema.safeParse(undefined).success`, `schema.safeParse(null).success` |

Not rejected, because Zod v4 does not deprecate them: `.superRefine()`, `.strip()`, `.strict()`, `z.promise()`. Provenance is file-local: schemas returned by unknown functions or imported from another application module are unknown; mutable bindings do not prove identity. `parse()`/`safeParse()` results are data, not schemas. Ordinary RPC methods, unrelated imports and shadowed bindings are not treated as Zod. The supported schema-method set is explicit; this scanner is not the TypeScript type checker.

The normal consumer update removes the retired plugin reference from root/override plugin arrays and reachable consumer-owned relative `extends` presets, and moves a `no-legacy-zod-api.grit` deferral reason to the semantic rule ID inside the controlled-file transaction. Traversal is bounded to 64 configurations of at most 1 MiB each, checks physical consumer boundaries and leaves installed/generated presets untouched. Dry-run writes nothing and install failure restores the original configurations. `quality plugins` also performs the same cutover for explicit policy regeneration. Comments and unrelated plugins remain; conflicting old/new deferral reasons refuse instead of guessing. No retired Grit shim is shipped.

## Ambient namespaces

`no-runtime-namespace` in the shared semantic scanner accepts namespaces only in ambient context, with recursively type-only members: interfaces, type aliases, type exports and nested type-only namespaces. Ambient context includes `declare global`, explicit declarations and declaration files. Prisma JSON typing uses this common policy without a name/path exception. Value members, functions, classes, enums and executable namespaces are rejected, including inside ambient namespaces. Ordinary global and string-literal module augmentations retain their TypeScript meaning.

The scan covers JavaScript/TypeScript, including module and declaration extensions in declared scan roots. The existing empty-default and catch checks retain their original non-declaration `.ts`/`.tsx` scope. Biome `noNamespace` is not enabled by the shared preset; namespace policy has one owner. Semantic rule deferrals use their IDs in `rules.deferred`, preserve the reason, and are reflected in the quality verdict.

## Second names

`name-alias` in the shared semantic scanner refuses a second name for a binding the module already holds, because a reader and a search then find half of the thing:

- `const A = B` where nothing assigns `B` again (an import, a function, a class, an enum or a `const`), at module level or inside a function;
- `type A = B` for a named type with no type arguments on either side;
- `import { a as b } from './…'` from a module of the repository when no other `a` is bound in the file, and `export { a as b }` of the repository's own binding.

A copy of a `let`, a parameter or a catch binding is a snapshot and passes. A rename of a package from elsewhere passes: its names are not ours to fix; so does a rename of a JSON module's key (`import { version as productVersion } from '../package.json'`), whose name is the data file's. `const Contract: Shape<Writer, Reader> = Definition` passes, because the annotation gives the value a type its inferred type is not; so does a type written in place, such as a mapped type keyed by method name, an object, union or function type. A plain named type, a keyword or `typeof` the target (`const name: Name = NAME`) does not. A second name kept on purpose says why on the line above or at its end, `// alias: <reason>`, and an `alias:` comment that excuses nothing is itself refused.

An empty handler (`catch {}`, `.catch(() => {})`) is explained either inside its block or by `// tolerates: <reason>` attached to its statement, the same marker the strict signals read.

## Exports nobody imports

`unused-export` reads the whole repository — every file Git lists, scanned or not; outside a Git checkout it judges nothing, because the files that import a module are unknown there — and refuses an export that no module imports and no package publishes:

- an import takes the names it lists; a namespace import, `import('…')` with a literal path, `require('…')` and `import('…').T` take every export; `const { a } = await import('…')` takes `a`;
- a re-export is not a use: it passes the use it receives on to the module it names, so a barrel nobody reads leaves both the barrel's name and the original unused;
- a package's `exports`, `main`, `module`, `types` and `bin` are public, with everything they re-export; a package whose entry is not in the tree (built output) is public whole, because what it publishes cannot be read from source;
- a module's own use of a name does not keep its `export`;
- a type that a used export names in its own types — directly, or through another declaration of the module — is used: a module that infers the type of that export writes the name into its `.d.ts`, and without the `export` its declaration emit fails with TS4058.

Imports in `.vue`, `.svelte`, `.astro` and `.mdx` files count, and so do the imports of a declaration file (`.d.ts`), and so does `import { a } from …` written into a string a test runs as another program. Tests (including `*.typecheck.*` compile-time type checks), declaration files, default exports, tool configuration (`*.config.*`), stories and a framework's route files (`page`, `layout`, `not-found`, `global-not-found`, `route`, `middleware`, files under `pages/` and `routes/`, and every module under `app/` or `src/app/` of a package that depends on `expo-router`) are not judged. A framework reads names from those files (`viewport`, `generateMetadata`, `ErrorBoundary`, `unstable_settings`), so every name they export counts as used, and a name they re-export from another module is used there too. In a workspace where a package depends on `react-native` or `expo`, an import of `./store` also uses the same name of `store.ios`, `store.android`, `store.native` and `store.web` beside it, which Metro takes in its place; a name nobody imports is still refused there. A module a tool's configuration (`*.config.*`) names by a relative path, as a bundler's alias does, is used. An export kept on purpose says why above it, `// unused-export: <reason>`, and one that excuses nothing is itself refused.

## Copied contract types

`shadowed-contract-type` refuses an `interface`, `type` or `enum` declared under a name that a package of the same workspace publishes, when the declaring module's package depends on that package: the copy and the contract are then edited apart. The dependency is resolved from the module as Bun resolves it, so a package of the same name outside the workspace (`node_modules`) is not one. A declaration in the publishing package itself is its own. A copy kept on purpose says why, `// shadowed-contract-type: <reason>`; one that excuses nothing is refused.

## Locale keys

`locale-key-parity` runs in `devkit quality check` for the catalogs `rules.i18n.catalogs` declares: each locale of a catalog (`<root>/<locale>/<name>.json` or `<root>/<locale>.json`) holds the keys of the reference locale, flattened to dotted paths — a key one language lacks shows the reader the raw key, and a key only one language holds is a translation nobody reads. Without `reference` each locale is compared with every key the catalog holds. A missing file is named, and a catalog of fewer than two locales is refused rather than left silent.

## Calendar release version time zone

`non-utc-release-version-zone` (blocking, ceiling `0`) runs in the shared semantic scanner (`devkit quality check` / `scan`) across `rules.scan.roots` and any `scripts/release/` directory even when `scripts/` is outside `rules.scan.roots`. It flags non-UTC `timeZone` literals in calendar `versionStrategy` / `planCalendarVersion` declarations (including local `const` bindings) and secondary non-UTC release/version day literals (`RELEASE_*TIME_?ZONE` / `VERSION_*TIME_?ZONE` or non-UTC `Intl.DateTimeFormat`/`toLocaleDateString` calls inside release/version-day files or functions), while skipping test files, test fixture directories (`test/`, `tests/`, `__tests__/`), `.d.*` declarations and unrelated business time zones.

## CJS path globals in ESM sources

`no-cjs-dirname-filename` (blocking, ceiling `0`) runs in the shared semantic scanner (`devkit quality check` / `scan`) over ESM source modules (`.mts`/`.mjs`, `.ts`/`.tsx` unless the nearest `package.json` declares `"type": "commonjs"`, and `.js`/`.jsx` when the nearest `package.json` declares `"type": "module"`, excluding non-ESM classic browser scripts under `public/`). It flags free runtime references to `__dirname` and `__filename` (including `typeof __dirname`, which `bun build --target bun` still replaces with a literal absolute build path) while skipping `.cjs`/`.cts`, `.d.*` declarations, test and test-support files (`*.test.*`, `*.spec.*`, `test/`, `tests/`, `__tests__/`, `fixtures/`), lexically or `var`-shadowed bindings, non-computed member properties (`globalThis.__dirname`), non-computed object/class keys, string literals and pure TypeScript type positions (`type T = typeof __dirname`). Intentional exceptions require `// cjs-dirname: <reason>` attached to the reference or enclosing statement, and an idle `// cjs-dirname:` marker that excuses no reference is refused.

## Owner leaks and private names

`devkit quality check` (and standalone `devkit quality owner-leaks`) enforces two complementary leak checks without storing any private words, personal names, profiles, hostnames, device names, or LAN subnets in public or client repositories or in `stitchdevkit`:

1. **Structural `owner-home-path` (Layer 1, enabled by default with ceiling `0`):** runs automatically inside `devkit quality check` for every repository whose `.passport.json` does not declare `identity.policy: "own-private"` (covering `public-source`, `client-source`, and product repositories that omit `identity.policy`). It scans `rules.scan.roots`, non-backlog documentation roots (defaulting to `docs/`), and root metadata/documentation files (`README.md`, `package.json`, `.passport.json`) for real OS home paths (macOS `/Users`, Windows `C:\Users`, `file:///home`, and Linux `/home` with home subdirectories), allowing synthetic placeholder usernames (`tester`, `example`, `example-user`, `fixture-user`, `someone`, `builder`, `alice`, `bob`, `user`, `dev`, `runner`, `ci`, `agent`, etc.), HTTP(S) URL pathnames, and web/API routes under `/home` (for example `/home/devices`). Genuine test fixtures for privacy scanners may attach `// owner-home-path: <reason>` on the matching line or immediately above it (an idle exemption is refused); temporary repo-level migration waivers use `rules.deferred["owner-home-path"]` in `.passport.json`.
2. **External private dictionary `private-name` (Layer 2):** reads newline-delimited dictionary file(s) stored strictly outside the public/client repository. Dictionary sources are resolved automatically in this order:
   - **Explicit override:** `--private-names <file>` or `DEVKIT_PRIVATE_NAMES=<file>` (fails closed when missing, unreadable, or invalid).
   - **Automatic discovery (for non-`own-private` repositories when no explicit override is set):** merges any existing machine-level owner dictionary (`$XDG_CONFIG_HOME/devkit/private-names.txt`, falling back to `$HOME/.config/devkit/private-names.txt`) with the paired private workspace dictionary found via a sibling `own-private` checkout whose `.passport.json` declares `source.repositoryId` matching this repository:
     - either the explicit path declared in the paired private workspace's `.passport.json` under `rules.privateNames` (fails closed when that file is missing; `rules.privateNames` is refused in public/client passports),
     - or the conventional `.devkit/private-names.txt` inside the paired private workspace.
   - **Clean CI machines:** when no dictionary exists on the machine and no explicit file was requested, `devkit quality check` passes safely and explicitly reports `private-name dictionary not present on this machine`.
   - **Folders of others:** a folder beside the repository that this account may not read is passed over, and the summary counts such folders, because one of them could be the paired workspace. The paired workspace itself fails closed when its dictionary cannot be read.
   - **Dictionary syntax (`private-names.txt`):**
     - Blank lines and `# ...` comments are ignored.
     - Bare entries match case-insensitively as whole words/phrases (Unicode-aware word boundaries, supporting Latin and Cyrillic, so `HomeTV` matches `hometv` without matching `myhometv2`).
     - `prefix:<literal>` entries match case-insensitively as substrings/prefixes inside URLs, IP addresses, paths, profiles, and suffixed hostnames (for example `prefix:198.51.100.` or `prefix:studio-box`).
     - `allow:<repo-relative-path-or-glob>` entries exempt legitimate repository-relative files or globs from `private-name` checks (never exempts `owner-home-path`; absolute paths, `..`, and repository-wide wildcards such as `*` or `**` are refused).
   - **Built-in repository metadata exemption:** declared `identity.repositoryId` / `originRepositoryId` values on metadata fields in `.passport.json` (`repositoryId`, `originRepositoryId`) and `package.json` (`repository`, `url`, `homepage`, `bugs`) are masked before `private-name` matching, while descriptions, scripts, prompts, tests, comments, schemas, and docs stay strictly checked.
   - **Actionable diagnostics and non-disclosure:** every finding names the exact file, line, match, and rule to replace it with neutral synthetic placeholder data; clean runs (text and `--json`) never disclose dictionary paths or entries.

```bash
# Automatic discovery in a public/client repo (uses ~/.config/devkit/private-names.txt and paired -dev/.devkit/private-names.txt)
devkit quality check

# Explicit override from a product checkout
DEVKIT_PRIVATE_NAMES=../my-app-dev/tools/private-names.txt devkit quality check
devkit quality check --private-names ../my-app-dev/tools/private-names.txt

# Standalone scan (whole repo or changed files from git diff)
devkit quality owner-leaks --root ../my-app --private-names tools/private-names.txt
devkit quality owner-leaks --root ../my-app --private-names tools/private-names.txt --json src/a.ts src/b.ts
```

Example paired private workspace `.passport.json` entry (optional when `.devkit/private-names.txt` is used):

```json
{
  "schemaVersion": 1,
  "identity": { "repositoryId": "owner/my-app-dev", "policy": "own-private" },
  "source": {
    "repositoryId": "owner/my-app",
    "policy": "client-source",
    "documentationRoot": "docs"
  },
  "rules": {
    "privateNames": "tools/private-names.txt"
  }
}
```

Projects that previously maintained local `owner-home-path` and `private-reference` counters (such as a local `scripts/code-shape-counters.ts` duplicate) can remove them once `devkit quality check` runs on this release and place their personal/project dictionary in `$XDG_CONFIG_HOME/devkit/private-names.txt` and/or `<paired-dev>/.devkit/private-names.txt`.

## The script a repository writes in

DevKit has no opinion on the language of a project. A repository that wants its documents and comments kept in one script says so in `.passport.json`, and `devkit quality check` then holds it to that:

```json
{ "rules": { "proseScripts": ["Latin"] } }
```

The names are those of Unicode scripts: `Latin`, `Han`, `Cyrillic`, `Hangul` and so on, one or several. Without the key nothing is checked, whatever `identity.policy` is. A script is not a language: `Latin` cannot tell English from French.

Only what a person reads is judged: a document (`.md`, `.mdx`, `.txt`, `.rst`) and a comment of a source. A line is refused when it has more words of other scripts than of the declared ones, so a sentence about a foreign word passes. A string, a label, a dictionary, a test sample, a document in a `test` or `fixtures` folder and code quoted in a document are data and may hold any letters, so there is no list of exceptions. It reads the text files Git lists, tracked or not yet.

```bash
devkit quality prose-scripts                    # the whole repository
devkit quality prose-scripts --staged           # what is staged, for a commit hook
devkit quality prose-scripts --json docs/a.md   # these files
```

## Strict owner file reading

`stitchdevkit/quality/backlog` exports `readOwnerFile`, `OwnerFileError`, `OwnerFileErrorCode` and `ResolvedOwnerFile` beside `ownerFilePath` and `OwnerFileSchema`. Unlike `resolveDocumentStampZone`, `readOwnerFile(environment)` never falls back to the system time zone: it resolves `$XDG_CONFIG_HOME/devkit/owner.json` (falling back to `$HOME/.config/devkit/owner.json`) and refuses missing environments, absent files (`owner-file-missing`), unreadable paths (`owner-file-unreadable`), malformed JSON, schema violations and unknown IANA zones (`owner-file-invalid`) with the exact file path and reason. `devkit doctor` runs the matching `owner-file` check, failing blockingly on unreadable or invalid owner files and warning non-blockingly (`status: 'warning'`, `⚠`) when the file is absent or diverges from `/etc/localtime` on macOS.

## Running tests

```json
{ "scripts": { "test": "devkit quality test" } }
```

`devkit quality test [paths…] [--workers N] [-- bun test arguments]` runs `bun test --parallel`
with a worker count derived from the memory the command was given: the tightest `memory.max` on the
process's cgroup path divided by a 384 MiB per-worker budget, then capped by cores and by the number
of test files; with no memory limit the cap is 8. A release node runs gates in a scope with
`MemoryMax` while `os.cpus()` still reports the whole machine, so a count taken from cores alone is
how a suite gets killed rather than slowed. The first line on stderr names the count and what it was
derived from; the exit code is `bun test`'s. Measured on three consumers, one file at a time against
four workers: 30–33 s → 11.5 s, 19.2 s → 8.5 s, 8.4 s → 3.9 s, whole-tree peak 391–500 MiB.

## A repository's own banned import

A repository bans its own imports with `rules.boundaries.restrictedImports`, not with a
`noRestrictedImports` override in `biome.json`: Biome replaces that rule's options on the last
override that matches a file, so the override would erase the raw-package bans of the materialised
`restricted-imports.json` in the files it covers. `devkit quality policy` refuses such an
override (`restricted-imports-overridden`).

```json
{
  "restrictedImports": [
    {
      "group": ["**/shared/src/**"],
      "message": "Import the package, not its source",
      "except": ["packages/shared"]
    }
  ]
}
```

`except` takes the paths a boundary takes (the path and everything beneath it). After changing it,
run `bun run quality:plugins`: every override of `restricted-imports.json` then carries the own ban
beside the DevKit ones.

## Frontend query ownership

A repository may declare `rules.boundaries.frontendQuery` with `version: 1`, presentation and
owner globs, exact provider/raw-owner exceptions with reasons, query package modules and API
client modules. `devkit quality policy` then rejects query packages, inline query keys and
API clients in presentation files; rejects server-state imports outside owner globs; and rejects
missing or stale exact exceptions. Query packages are marked `owner` for reusable wrappers or
`raw` for low-level libraries. Raw access is legal only in an exact `rawOwners` entry, so
composite, infinite and dynamic queries stay possible without making raw access the default.

```json
{
  "version": 1,
  "presentation": ["src/components/**/*.tsx"],
  "owners": ["src/queries/**/*.ts"],
  "providers": [{ "path": "src/app/query-provider.tsx", "reason": "composition root" }],
  "rawOwners": [{ "path": "src/queries/feed.ts", "reason": "dynamic useQueries" }],
  "queryPackages": [
    {
      "module": "@tanstack/react-query",
      "kind": "raw",
      "providerExports": ["QueryClient", "QueryClientProvider"]
    },
    { "module": "react-query-kit", "kind": "owner" }
  ],
  "apiClients": ["@app/api"]
}
```

## Where `process.env` may be read

`style/noProcessEnv` is an error everywhere except in one module of each package: the module that
validates the process environment once (`stitchkit/env`), at `src/env.ts` or under `src/env/`. The
preset (`configs/biome.json`) exempts exactly the paths `**/src/env.ts` and `**/src/env/**/*.ts`. The
rest of the application imports the values that module exports. A read anywhere else stays an error,
including `src/environment.ts`, `src/cli/env.ts` and an `env.ts` outside `src/`.
`quality/test/the-application-env-module-reads-process-env.test.ts` holds both sides.

## Assertions and `as const`

`no-type-assertions` refuses `as T` and `<T>value`: they tell the compiler a type nobody proved.
`as const` tells it nothing of the kind. It only keeps a literal as narrow as it is written, and
`const x: 'write' = 'read' as const` still does not compile, so the rule lets it pass.

A literal keeps its type by `as const`, and `useAsConstAssertion` rewrites `const read: 'read' = 'read'` into
that. `noInferrableTypes` still names an annotation that only repeats the value, but no longer removes it
under `--write`: Biome calls that fix safe, and it is not one for a literal. `const accepted: true = true`
became `const accepted = true`, and a field made of it turned from `true` into `boolean`. Write
`true as const` there; `--write --unsafe` removes the harmless ones (`let count: number = 1`).

`useHookAtTopLevel` is left to Biome's own judgement of a package: it runs where the nearest
`package.json` depends on React, and a method called `usePolicy` in server code is not a hook. The `core`
profile has no such judgement and keeps the rule on everywhere.

Three recommended rules of Biome are off in the strict profile, because what they refuse is often right:

- `useDomNodeTextContent`: `innerText` is the text a reader sees, with its line breaks; `textContent` also
  holds hidden text and has no lines.
- `noNoninteractiveTabindex`: a scrollable region needs `tabIndex={0}`, or the keyboard cannot scroll it.
- `noTemplateCurlyInString`: `'${SHELL:-/bin/bash} -l'` is a shell command. `forgotten-backticks` below
  looks for the mistake itself.

An annotation over unchecked JSON is an assertion without the word. `JSON.parse(text)` and
`await response.json()` return `any`, so `const config: Config = JSON.parse(text)` promises a shape
nobody looked at. The semantic rule `unchecked-json-type` refuses it in product code, through a member
(`JSON.parse(text).scripts`), a default (`?? {}`) and a condition as well:

```ts
const value: unknown = JSON.parse(text);
const config = ConfigSchema.parse(value);
```

A value somebody did check carries `// unchecked-json: <reason>`; a reason that explains nothing is
refused too. The rule reads variable and class field declarations by their syntax. It does not follow a
value that is returned, assigned later or passed to a function.

## Forgotten backticks

`'Hello, ${name}'` in ordinary quotes shows the reader the placeholder. The semantic rule
`forgotten-backticks` refuses it in product code and scripts where `name` is a value the line can read: an
import, a variable, a parameter. A name unknown at that place belongs to another language, such as a shell
command or a piece of another program's source, and passes.

A placeholder that is looked for passes too: the first argument of `replace`, `includes`, `split` and
their like, a side of `===`, a key of an object. Any other one meant as text carries
`// not-a-template: <reason>`; a reason that explains nothing is refused.

## Awaits that Bun 1.5 needs

Two forms worked by accident before Bun 1.5. Both rules read the syntax tree, tests included.

`forgotten-assertion-await` refuses an assertion that answers with a promise and is a statement of its own:

```ts
expect(load()).rejects.toThrow();             // the lines below run before it
await expect(load()).rejects.toThrow();       // right
```

Bun used to block on `.rejects`, `.resolves` and `toThrow()` of an async function. Now they return a promise. The
test still fails when the assertion does, but the code after it runs first: a cleanup, a second call, a changed
state. An assertion that is returned, kept, or passed to `Promise.all` passes. `toThrow()` is judged only where
the async function is written in the call.

`endless-top-level-await` refuses `await new Promise(() => {})` at the top level of a program. A process with
nothing left to do now ends there with code 13. A program written as a text, for `bun -e` or a file, is read as
a whole, an array joined with `join()` included.

```ts
setInterval(() => {}, 1_000);                 // holds the process until it is stopped
```

The rule is silent when the program visibly opened something before the wait: a server, a socket, a timer, a
child process, its input. They hold it even after `unref()`; a signal handler holds nothing. What an imported module keeps open is not visible: say
it with `// held-open: <reason>`; a reason that explains nothing is refused. A wait inside a function is
not judged, because only its caller says what else is running: check those by running the program on Bun 1.5.

## Where a program is compiled

`bun build --compile` and `Bun.build({ compile })` write a file as large as the program, `.<hash>.bun-build`, into the
working directory and not beside `--outfile`. A build that is stopped leaves it there, in the middle of a repository.

`program-compiled-in-place` refuses both, tests included. Take `buildBunProgram` of `stitchkit/service-host`, which gives
every build a folder of its own:

```ts
import { buildBunProgram } from 'stitchkit/service-host';

const stop = new AbortController();
process.once('SIGINT', () => stop.abort());
await buildBunProgram({
  entry: 'src/cli.ts',
  outputPath: 'dist/tool',
  signal: stop.signal,
  timeoutMs: 120_000,
});
```

`signal` and `timeoutMs` need StitchKit 0.154.0. They end a build at once with the code `CANCELLED` or `TIMEOUT`, leave nothing
behind and keep the program that was there. So a build that has to be stopped needs no command of its own.

A command passes when its working directory is visibly one of these:

| Working directory | Where |
|---|---|
| a folder in `node_modules` or `dist`, such as `node_modules/.cache/build` | everywhere |
| `tmpdir()`, `/tmp`, `mktemp -d` | in a test only |

A program compiled outside its project carries the path from there to its sources, the home folder of its builder included, because Bun writes the
modules by their paths from the working directory. So a temporary folder is not enough for a program that others get.

- `Bun.build({ compile })` takes no working directory, so it is always refused.
- Commands are read in lists of arguments, in `$` of Bun, in `exec` and after `sh -c`. `devkit quality check` also reads `scripts` of every
  `package.json` and the `.sh`, `.bash` and `.zsh` files.
- Another place needs `// compiles-in: <reason>`, in a shell file `# compiles-in: <reason>`. In TypeScript a reason that explains nothing is refused.
- Words put together in another file or by `push` are not followed.

A build for another system needs the Bun of that system. When its environment has neither `HOME` nor `BUN_INSTALL_CACHE_DIR`,
Bun keeps the download in `.bun-cache` of the working directory, so every new folder downloads it again. Pass
`BUN_INSTALL_CACHE_DIR` to a command that starts with a clean environment.

Do not hide `*.bun-build` in `.gitignore`: a file that shows up says that something still compiles in place.

## The app of a background service

macOS lists every `.app` in `/Applications` and `~/Applications` as an app, also one with no window:
`LSBackgroundOnly` and `LSUIElement` do not take it out of Spotlight. A product that keeps its service
there is shown twice. The semantic rule `service-app-in-applications` refuses the path of a
`<Name> Service.app` in such a folder, written as one string or joined from parts, in product code and
scripts. Its place is `~/.local/libexec`. Code that names the earlier place on purpose, to move a service
out of it, carries `// service-app-place: <reason>`; a reason that explains nothing is refused.

## Swift

`devkit quality check` reads the `.swift` files Git lists, wherever they lie, so `rules.scan.roots` does not name them.
Comments and text in quotes are no code. A repository without Swift has nothing to declare.

`swift-popover-by-hand` refuses `show(relativeTo:…)` of `NSPopover`, also broken over lines or taken as a function. AppKit
gives the popover its place once, before SwiftUI has said how large the content is, so near an edge it grows out of the screen.

| Instead | When |
|---|---|
| `StitchPopover` of `stitchkit-macos` | the popover is opened from AppKit |
| `.popover(isPresented:)` | the view that opens it is SwiftUI |

```swift
StitchPopover { LampCard(lamp: lamp) }.show(at: rect, of: view, edge: .bottom)
```

Without `at:` it is shown at the whole view. `edge` is the side as it is seen on the screen: `.top`, `.bottom`, `.leading` or `.trailing`.

Another place needs `// popover-place: <reason>` beside the call or above it; a reason that explains nothing is refused. The share
menu, `NSSharingServicePicker`, has a method of the same name and passes when its type is written in the same file.

## The rights of other programs

A service that lets other programs in keeps what each may do in one shape: who, where, which ability, which action and
for how long. `defineAccess` of `stitchkit/local-service/contract` declares it, and `createLocalAccessStore` asks the owner, answers
before each action and takes a right back.

The semantic rule `client-rights-by-hand` finds such a service by `createLocalClientStore` of `stitchkit/local-service` in product code, and refuses:

| What | Why |
|---|---|
| A repository that opens the store and never calls `defineAccess` | What a program may do has no declared place, action or end. |
| A list of words in the `policySchema` of the store: an array, a set or the keys of a record of `z.enum` or literals | `camera` in such a list opens every camera, for good. Each word is an ability of `defineAccess`. |

The schema is read through constants, `extend`, spread shapes and the other packages of the repository, and the list is named
where it is written. A list of names, such as the devices of a client, passes.

A service that keeps its clients without the store of StitchKit is not found. A repository that moves later defers the rule with
its reason: `"deferred": { "client-rights-by-hand": "…" }` under `rules` of the passport.

## The folders of a program

A command typed in a terminal and the service beside it have different `HOME` and `XDG_*`, and a path
written in two places is changed in one of them first. Then a command says «saved» and the service reads
another file. `programFolders` of `stitchkit/program` answers both the same.

The semantic rule `program-folder-by-hand` refuses, in product code and scripts:

- a path under the home, joined or in a template: `.config`, `.cache`, `.local/share`, `.local/state`,
  `Library/Application Support`, `Library/Caches`, `Library/Logs`;
- `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_STATE_HOME` and `XDG_CACHE_HOME`, read by name;
- `/etc/<name>`, `/var/lib/<name>` and `/var/cache/<name>`, where the name is the one of a package or a command
  of this repository.

The folder of another program, or the earlier place of one's own while its files are moved, carries
`// program-folder: <reason>`; a reason that explains nothing is refused.

## Loading a module late

`no-unapproved-dynamic-import` keeps `import()` inside `dynamic()`, React `lazy()` or a
`loadOnDemand()` helper. The helper does nothing by itself, so `load-on-demand-reason` asks what loading
late gains, beside the call:

```ts
// load-on-demand: the native bindings cost 40 ms and one command of nine needs them.
const native = await loadOnDemand(() => import('./native.ts'));
```

One reason above a function or a table explains every load inside it, so a list of commands that each
load their own code says it once. Without a gain worth a sentence the answer is an ordinary import.
Scripts are asked like the product: a script pays for a late load at every start too. Tests are not:
they load a module late on purpose, to replace what it reads.

### A declared bundler virtual module

`rules.virtualModules` in `.passport.json` binds an exact `virtual:` specifier to real files of the
same package boundary:

```json
{
  "specifier": "virtual:pages",
  "provider": "packages/web/vite-pages.ts",
  "bundlerConfig": "packages/web/vite.config.ts",
  "declaration": "packages/web/src/virtual.d.ts"
}
```

`findImportBoundaryViolations(scanRoots, { root, virtualModules })` from
`stitchdevkit/quality/policy` uses the same contract as the `imports` and `check` commands.
The schemas `VirtualModuleDeclarationSchema` and `ImportBoundaryOptionsSchema` are available through
the same `stitchdevkit/quality/policy` subpath. Paths are normalized and repository-relative, and
neither the files nor their parent directories may be symlinks. The config holds a direct relative
runtime `import` of the provider, a side-effect import included; `require`, a re-export, a dynamic
import and a wholly type-only import do not qualify. An explicit extension is preferred; a limited
extensionless resolution of `.ts/.tsx/.mts/.js/.mjs` and `index.ts/index.js` is supported.
The declaration holds an exact top-level `declare module 'virtual:pages'`, with no top-level
imports/exports: a module augmentation is not an ambient declaration. A duplicate or invalid
entry is refused even when no import uses it. A neighbouring workspace package does not inherit the allowance.
An unknown virtual import is refused before npm dependencies, workspace names and TypeScript aliases.

The check proves the declared static link, not the bundler's execution: whether the plugin is in
the effective config, `resolveId/load`, whether tsconfig includes the `.d.ts`, and the types of the
exports are checked by the consumer's ordinary build/typecheck. No provider code runs during a quality check.

Built-in Astro virtual modules under the `astro:` scheme (such as `astro:content`, `astro:assets`,
`astro:components`, `astro:transitions`, `astro:transitions/client`, `astro:middleware`,
`astro:actions`, `astro:env/client`, `astro:env/server`, `astro:i18n`, `astro:schema`,
`astro:config/client`, `astro:config/server`, `astro:prefetch`, `astro:container`, and
`astro:static-paths`) are accepted by `import-boundary` when `astro` is declared in the owning
package or workspace root manifest chain, and refused with `astro` named when `astro` is absent.
Malformed `astro:` specifiers are refused even when `astro` is declared.

When TypeScript 7 projects declare non-empty `contentMappers` in `tsconfig.json` (directly or
through `extends`), `typescript-coverage` passes `--runExternalCode` to `tsc -p <config> --listFilesOnly`
so content-mapped projects are listed without `TS18068`, while keeping `--runExternalCode` omitted
for ordinary configs (preserving compatibility with compilers that do not accept the flag) and
still failing closed on broken configs or unresolvable mappers.

### Historical unknowns accepted by the owner

`rules.ownerAcceptedHistory` holds targeted decisions about an unknown historical author:

```json
{
  "task": "2020-01-01-old-task.md",
  "sha256": "<SHA256 of the task's exact bytes>",
  "rule": "missing-required-participant-role",
  "token": "authored",
  "acceptedBy": "repository owner",
  "acceptedAt": "2026-10-16T13:00:00+07:00",
  "reason": "The historical author is unknown; the owner has finished the search",
  "evidence": { "file": "docs/decisions/history.md", "sha256": "<SHA256 of the decision's bytes>" }
}
```

`OwnerAcceptedHistorySchema` is exported from `stitchdevkit/quality/policy`.
The basename resolves to exactly one canonical task file. The task must provably precede the
decision; impossible dates and a decision in the future are refused. For a `created` without a time,
the upper bound of the day is taken in UTC−12; an unknown time is not turned into an invented instant.
Regular task/evidence files with no symlink in the chain are required. The task's SHA256 binds the
decision to all of its bytes: a change of its text, journal or lifecycle requires a new exact decision.
A duplicate, a missing target, a stale digest or a decision without a matching authored
finding is refused. Other rules, roles, files and new entries are not covered by the exception.

`inspectBacklogContract` runs the ordinary check first. `rawFindings` keeps the original
findings; `ownerAcceptedHistory` holds the original finding and the decision, and `findings` remains the
actionable verdict. `outsideFindings`, `authorlessJournals`, CLI text and `backlog --report`
keep the accepted unknown visible. The author journal, the raw corpus and the immutable archive are
not rewritten. This is a trusted declaration of the repository owner; the digest verifies the bytes but
does not attest a person's identity or the authenticity of their decision. Semantic `rules.deferred`
does not replace this contract.

## Plans that prove themselves

Three commands point at a project's own plan. Each reads one JSON declaration
(`--declaration <file>`, relative to the root) and exits 0 clean, 1 with findings printed one
per line, 2 for a declaration or a file it could not read. What a project calls things stays
in its declaration; these commands know no words of its documents.

`devkit quality plan-numbers [root]` recomputes what a plan writes by hand. A wave is the
longest path along `depends-on` through open tasks; a closed or frozen (`icebox`) task does not
count, a task with an `owner` stands in no wave, a cycle is a finding. A done task needs `completed` and no
`waiting-on`; an open one has no `completed`. An open task that depends on a frozen one is a finding.

```json
{
  "schema": "plan-numbers/v1",
  "outside": ["2026-01-01-the-umbrella.md"],
  "waveTables": [{ "document": "docs/PLAN.md", "header": "Wave" }],
  "counts": [
    {
      "document": "docs/PLAN.md",
      "pattern": "(\\d+) children, (\\d+) open",
      "values": [
        { "count": "children", "of": "2026-01-01-the-umbrella.md" },
        { "count": "open" }
      ]
    }
  ]
}
```

`header` is the first cell of the row that begins a table; below it a row is
`| <wave> | \`short-name\` … |`, a short name being the task file without its date and
extension. `count` is `total`, `open`, `children` (typed `part-of` members of `of`) or `chain`
(the open tasks `of` waits for). Each capture group of `pattern` is compared with the value at
its position, and a sentence that is gone is a finding.

`devkit quality stage-scope [root]` checks that a tree stayed inside the authorized stage.
The manifest stays immutable evidence: `{ "files": [{ "path", "sha256" }] }`.

```json
{
  "schema": "stage-scope/v1",
  "source": "../product",
  "manifest": "docs/sources/starter-manifest.json",
  "stage": {
    "task": "2026-01-01-schema.md",
    "allowed": ["packages/db/", "package.json"],    "forbidden": [".env", "ecosystem*.cjs"],
    "local": [".env", "node_modules/", "dist/"],
"required": ["packages/db/prisma/sales.prisma"],
    "removed": ["packages/db/schema.prisma"],
    "moved": [{ "from": "a.toml", "to": "packages/db/a.toml", "sameBytes": true }]
  }
}
```

`allowed` is a directory (a trailing `/`), a path or a glob. A manifest file outside it keeps
its original bytes; a new file outside it is named. `forbidden` wins over `allowed`, and a
pattern with no `/` also matches a file name at any depth, and brackets are literal, so
`app/[locale]/` names that directory. The tree is everything on disk: what git ignores counts too,
unless `stage.local` calls it local (`"local": [".env", "node_modules/"]`), so editing
`.gitignore` hides nothing, and a tracked `.env` is named whatever `local` says. A nested
repository is one entry, and a link where the manifest holds a file is a change. An empty tree
is a finding. The stage's task must be an open task of the backlog.

`devkit quality requirements-trace [root]` proves a requirements document whole: every
block has an entry, each entry quotes its block on the page a reader can open, and reaches a
specification, a task and a check; each `requirements` claim of a task outside `icebox`, including
`done`, reaches the trace. Completion preserves both directions of the check: a trace names tasks
that claim its block, and each task's claim reaches the trace. Frozen tasks claim nothing and
cannot cover a requirement.
`devkit quality requirements-index <docx> --index <file> --pages <file> [--id-prefix <prefix>] [--trace <directory>]`
writes the two source files from the DOCX: blocks are paragraphs and table rows, pages come from
`lastRenderedPageBreak` as Word last rendered them. A break before the first character moves
a block to the next page.

```json
{
  "schema": "requirements-trace/v1",
  "index": "docs/sources/requirements-index.json",
  "pages": "docs/sources/requirements-pages.json",
  "trace": "docs/spec/trace",
  "idPattern": "^R-\\d{3}$",
  "source": "docs/sources/requirements.docx",
  "nonRequirements": "docs/spec/non-requirement-blocks.json",
  "specs": ["docs/spec"],
  "specTexts": ["docs/architecture/contracts.md"],
  "questions": { "files": ["docs/spec/open-questions.md"], "pattern": "\\bQ\\d{2}\\b" },
  "prismaSchema": "../product/packages/db/prisma",
  "routes": {
    "document": "docs/spec/routes.md",
    "pages": "../product/packages/frontend/src/app/[locale]",
    "rootSegment": "[locale]",
    "built": ["mock"],
    "planned": ["planned"],
    "listedPrefix": "admin/"
  },
  "operations": { "headers": ["Operation"], "contractIntro": "^Contract `(\\w+)`" }
}
```

`trace` is a directory of JSON arrays, usually one file per domain. A block shared by two
domains has an entry in each.

```json
{
  "id": "R-056",
  "quote": "a continuous fragment of the block",
  "section": "3.3",
  "page": 3,
  "kind": "requirement | heading | context",
  "disposition": "covered | open-question | client-decided | not-applicable",
  "spec": "docs/spec/sales.md#line-price",
  "models": ["OrderLine.snapshot"],
  "service": "pricing.calculateLine",
  "screen": "/admin/orders/new",
  "task": "2026-01-01-pricing.md",
  "alsoTasks": ["2026-01-02-composer.md"],
  "check": "what would refute it: a scenario with a number",
  "questions": ["Q05"]
}
```

- `quote` is a continuous part of the block, compared with whitespace and Markdown emphasis
  squeezed.
- `page` comes from the pages file: `{ "pages": { "<id>": 3 }, "quotePages": { "<id>": { "<quote>": 8 } } }`.
  `quotePages` answers for a block glued across two pages and beats `pages`.
  `requirements-index --trace <directory>` writes it from the quotes of the trace; without
  `--trace` it names each such block. With `source` declared, the digest, every block
  and every page are recomputed from the document and a difference is a finding.
- `requirement` needs `spec`, `task` and `check`; `heading` and `context` need `spec`. A paragraph
  or table row is `heading` or `context` only with its reason in `nonRequirements`, and a heading
  block is never `context`.
- `task` is the main task, `alsoTasks` the others holding the block in `requirements`.
- `open-question` and `client-decided` need `questions`.
- `screen` is an address of the routes table; its `built` statuses have a `page.tsx`, its
  `planned` ones have none, and each page under `listedPrefix` stands in the table.
- `service` is a literal of the specifications or `<contract>.<operation>` from an operations
  table.

The same reads are exported on `stitchdevkit/quality/backlog` (`inspectPlanNumbers`,
`inspectStageScope`) and `stitchdevkit/quality/policy` (`inspectRequirementsTrace`,
`RequirementsTraceDeclarationSchema`).

## Diff weakening and strict signals

`devkit quality check` (and `evaluateQuality`) inspects the working-tree Git diff against `HEAD`
for review-only (`warning`, non-blocking, deferrable via `rules.deferred`) signals:

- `test-weakening-in-diff`: reports a net increase in calls through `.skip()`, `.todo()`, `.only()`,
  `.failing()`, `.skipIf()`, `.if()`, `.runIf()`, `.todoIf()` (including chained `.each(...)` /
  tagged-template `.each\`...\`` variants), `xtest()`, `xit()`, `xdescribe()`, `fit()`, `ftest()` or
  `fdescribe()` in modified or added test files; a reference to such a modifier chosen at run time
  (`const t = CI ? test.skip : test`); a deleted test file; and a test file renamed to a path no
  test file pattern matches. In an added file a skip that decides at run time
  (`test.skip(condition, reason)`, `test.skipIf(condition)(…)`) is not named, since nothing ran before
  it; its unconditional `skip`, `only` and `todo` are. Comments, string literals, `testRequiring(...)`,
  renames inside the pattern, an unstaged move with identical bytes, untouched existing skips and removed skips produce
  zero findings. An unstaged move with edits reads as a deletion: stage the new path to pair it.
- `diff-weakening-not-inspected`: a changed source file over 16 MiB on either side (a vendored
  bundle) is named instead of read, and a detector Git cannot answer reports the reason; the check
  continues with its own verdict. The diff covers the repository outside `node_modules`, `dist`,
  `build`, `.next` and `generated`, and exists only until the change is committed: on a clean tree
  (a release candidate, CI) these rules have nothing to report.
- `filter-weakening-in-diff`: reports new keys added to `.passport.json` `rules.deferred` (JSON and
  JSONC), expanded exemption/allowlist collections (`*EXEMPTIONS*`, `*ALLOWLIST*`, `*WAIVER*`, etc.,
  including `Object.freeze`/`Object.seal` wrappers and test guard files), and reduced regex pattern
  counts in non-test privacy/content-audit modules. Non-Git directories and repositories with an
  unborn `HEAD` return zero findings cleanly.

Repositories that parse untrusted external payloads or run data collectors may opt into the optional
`rules.strictSignals` profile in `.passport.json` (must declare at least one of `externalReaders` or
`collectors`; an empty `{}` object is refused):

```json
{
  "rules": {
    "scan": { "roots": ["src"] },
    "strictSignals": {
      "externalReaders": ["src/external"],
      "collectors": ["src/collectors"]
    }
  }
}
```

- **Opt-in boundary:** repositories without `rules.strictSignals` incur zero findings from these
  rules. Internal contracts outside the declared `externalReaders`/`collectors` prefixes and test
  files (`*.test.*`, `*.spec.*`, `__tests__/`, even inside declared prefixes) are unaffected. The
  profile judges JavaScript sources as well as TypeScript ones (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`,
  `.jsx`, `.mjs`, `.cjs`; never `.d.*` declarations), and a prefix that judges no non-test source
  under `rules.scan.roots` is refused by name (`collectors[0] "src/colector"`), so a typo cannot
  leave the profile on and silent.
- `strict-object-on-external-reader` (blocking under `externalReaders`): refuses Zod
  `z.strictObject()` / `strictObject()` / `.strict()` (resolved via Zod provenance, ignoring non-Zod
  methods) so upstream field additions do not break collection. Document deliberate strict external
  boundaries with `// strict-external: <reason>` (or a standalone JSDoc/block comment containing
  `strict-external: <reason>`) on the same line or immediately above the declaration.
- `unexplained-collector-fallback` (blocking under `collectors`): refuses `?? []`, `|| []`, `?? {}`,
  `|| {}` (including parenthesized or TypeScript `as`/`satisfies` forms) and `catch` / `.catch(...)` /
  `.then(..., onRejected)` handlers that collapse failures into `[]`, `{}`, `null`, `undefined`,
  `void 0` or a bare `return;`, unless an attached comment says `tolerates: <reason>` (bare empty
  `catch {}` remains owned by `silent-catch`).

## Local gate freshness and paired repositories

`devkit quality gate-status [root] [--json]` compares the Git working tree of `root`
against its local out-of-Git gate freshness receipt (`$XDG_STATE_HOME/stitchdevkit/gate-freshness/<sha256(realRoot)>.json`
or `$HOME/.local/state/stitchdevkit/gate-freshness/<sha256(realRoot)>.json`). Full gate runs
(`bun run gates` in `full` mode and consumer `verifySelf`, including reused attestations) write
this receipt outside the checkout with the timestamp and per-file SHA-256 + executable-bit manifest
proved by the gate. Any later edit, rollback, addition, deletion or executable-bit change immediately
makes `gate-status` print `gate: STALE (N files modified since last full gate; …)` and exit `1`;
an unchanged tree prints `gate: fresh (…)` and exits `0`; invalid arguments, non-Git directories,
missing state roots or I/O failures exit `2`.

`.passport.json` optionally declares `pairedRepos` (`{ repositoryId, relation, policy?, reason? }[]`,
using the `RepositoryRoleSchema` vocabulary: `source`, `private-workspace`, `acceptance-stand`,
`product-companion`) for repositories whose contracts or checks move with the declaring repository.
A `private-workspace` pair requires `own-private` policy when specified, and public or client
declarations cannot disclose `private-workspace` or `own-private` pairs. When declared,
`devkit quality backlog` and `devkit quality check` print a non-blocking
`paired repos:` reminder (once per run). Because `pairedRepos` is a top-level passport field
validated strictly by `PassportCatalogSchema`, add it to a repository's `.passport.json` only after
catalog readers run a DevKit release that recognizes it.

## Participant roles

`PARTICIPANT_ROLES` from `stitchdevkit/quality/backlog/browser` (and `stitchdevkit/quality/backlog`) is the closed vocabulary:
`authored`, `edited`, `implemented`, `validated`, `led`, `handed-over`. `edited` changed the
text without executing it; `implemented` did the work of the task. From
`rules.implementedRoleSince`, an `implemented` row dated at that hour or later on a task in
`inbox` or `planned` with no closed plan box, or in `done` with no outcome (no closed box and no
moved or rejected line of the vocabulary, the answer `done-without-closed-boxes` reads too), is
refused as `implemented-without-work`, except
that backlog inspection permits a lawful `in-progress` → `planned` external pause carrying a
valid machine blocker (`waiting-on`, `depends-on` or `release-requirements`). Earlier
rows stay as written, and `stamp` refuses appending a new `implemented` row directly in `inbox`
or `planned` before writing it.
`rules.participantModelRequiredSince` (refining `rules.participantIdentitySince`) requires a
non-empty exact runtime `model` on AI participant rows dated from that hour while keeping
explicit unknown `model: ''` valid for earlier rows.
`rules.participantProjectSince` (refining `rules.participantIdentitySince`) requires a non-empty
`project` key on private AI participant rows and a non-empty `title` on opaque `*:app/<id>`
addresses from that hour while keeping earlier rows historical. `stamp --participant` auto-populates
`project` from `.passport.json` `identity.project` (preferring the caller's checkout passport when
present without inheriting the target document's project, accepting `--project <key>` for cross-project
tools) and strips `address`, `title` and `project` on public/client policies. It also accepts epoch
lifecycle events (`event=open|slice:<N>|close`) on `docs/epochs/*.md` journals and updates `updated:`
with the real owner-timezone stamp.
In `DEFAULT_FIELD_ORDER`, `requested-by` stands immediately after `completed` and before `participants`.
`stamp --participant role=edited,…` adds no row when the last row is the same session's `edited`
and moves `updated`, unless the record keeps no session address or the edit crosses a dated rule.


### Task waits

The browser-safe `stitchdevkit/quality/backlog/browser` subpath exports `TaskWaitingOnSchema`,
its inferred `TaskWaitingOn` type, `readTaskWaitingOn` and structured result/issue schemas.
Pass YAML frontmatter without Markdown fences:

```ts
import { readTaskWaitingOn } from 'stitchdevkit/quality/backlog/browser';

const waits = readTaskWaitingOn(`waiting-on:
  - who: owner
    what: Approve the prepared result
  - who: session
    address: host:session
    what: Verify the consumer path
`);
```

`who` accepts `owner | session | event | task`; recipient and subject are trimmed. `what`
is required, nonempty and at most 300 characters. `address`, `detail`, `since`, `recorded`
and `until` are optional strings, with no invented values or date/address coercion.
`detail` is at most 1000 characters. Unknown keys and wrong YAML value types are errors.
An absent field returns `absent`; `[]` returns `valid`; null is invalid.

Every accepted entry retains `{index, value}`. Each rejected entry retains `{index, raw,
issues}`: the source fragment is text, so even cyclic YAML input produces serializable
diagnostics. Issues contain `reason`, `path`, one-based `line`/`column`, `message` and `raw`.
Container and YAML failures live in `errors`. A mixed list retains correct entries but
returns `invalid`; a consumer must retain that refusal when calculating readiness.
YAML 1.2 handles quoted keys, block/flow forms, multiline strings and bounded aliases.
Duplicate keys, unknown tags, unresolved aliases, excessive alias expansion and multiple
YAML documents are refused before domain interpretation.

`TASK_WAITING_ON_CONFORMANCE` in `stitchdevkit/quality/backlog/browser` is the
shared portable corpus. The parser has no Bun, Node or filesystem requirement. Fenced
Markdown writers use the common frontmatter splitter; prose after the closing fence is
not another YAML document. Backlog validation points into original Markdown by adding
that opening fence once. Invalid waits are not guessed or repaired: stamp, participant
append (including collapsed edits) and backlog repair check source and final bytes before
creating a temporary file. Closed records keep diagnostics in `unsettleable`.
