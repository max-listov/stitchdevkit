---
title: A repository declares itself in one file
description: Merge the two declarations a repository already writes into one versioned `.repository.json` — identity, layout, rules and domain — so no consumer, and no part of this package, keeps a second copy of facts the repository already knows.
type: decision
status: accepted
created: 2026-09-09
updated: 2026-12-29 16:49 +04:00
---

# A repository declares itself in one file

## Context

A repository already declares itself **twice**, in two files named after the tool that reads
each:

- `.backlog-contract.json` — `repositoryKey`, `requiredFields`, `requiredParticipantRoles`.
- `quality.config.json` — `schemaVersion`, rule adoption, boundaries, and an optional
  `repositoryContent` block carrying `repositoryId`, `role`, `policy`, `documentationRoots`,
  `backlogRoots` and classified surfaces.

The overlap is not incidental. `repositoryKey` and `repositoryId` are one fact under two
spellings. `documentationRoots` and `backlogRoots` are declared by both schemas. `role` already
exists, with the values `source` and `private-workspace`. One of the two files even carries the
missing-root refusal that the other's readers lack.

Naming a file after its reader is what produced this: a document called "backlog contract" cannot
hold identity, so identity went to the other file, and the facts that both readers need ended up
in both. A consumer that wants "what is this repository" reads two files and reconciles two
spellings, or — as measured at a consumer on 2026-09-09 — gives up and keeps a third copy in a
registry of other people's repositories, maintained by hand and therefore wrong exactly when
everyone is busy: a project with a checkout, a backlog and daily work was invisible to task
handoff in both directions because fourteen lines were never added to that registry, and the
refusal blamed the checkout.

## Decision

**A repository declares once; consumers aggregate; nobody keeps a copy — including this
package. A source/private pair is declared by its private half, the only side allowed to know both
repositories.**

The declaration is `.repository.json`. It absorbs both files above. Nothing new is invented where
something already exists: the spellings that survive are the ones already shipping.

### Why that name

The writer is a repository, and one product may have several. `.project.json` would name the
document after the thing it is not — two repositories of one product would each carry a
`.project.json` with different content. `project` is a field inside, because membership is one of
the facts a repository knows. `.project` is also taken by unrelated tooling, and a vendor prefix
would name the file after whoever wrote the reader, which is the mistake being corrected.

### What may be in it

A fact belongs here only if all three hold:

1. it is about **this** repository, except for its one source pair when this is the private half;
2. it cannot be **derived from the tree** cheaply and reliably;
3. something else would otherwise **keep a copy** of it.

Rule 1 removes `registeredKeys` from the declaration: the set of repository keys that exist is a
statement about unrelated repositories. It stays an argument to the checker, supplied by the
consumer that actually holds the registry. The source pair is different: the private half already
owns that relation, while writing the inverse into a public or client source would reveal the
private repository.

The rule also excludes runtime state — ports, hosts, the release currently serving — because it
changes without a commit, and machine paths and secrets of every kind.

### Shape

Four sections, named for the question each answers rather than for the tool that reads it. The
existing `quality.config.json` is already sectioned this way, so this is its shape continued
rather than a new one imposed.

- `identity` — `repositoryId`, `project`, `originRepositoryId`, `policy`
- `layout` — `documentationRoots`, `backlogRoots`, `surfaces`
- `rules` — backlog requirements, rule adoption, boundaries
- `domain` — `client`, `finance`, `orderSource`
- `source` — the paired source's `repositoryId`, policy and documentation root, on a private half
  only; the field name itself supplies the `source` role

`role` is not written. A declaration with a `source` block is the private workspace that is
allowed to know both halves; every other declaration is a source. The output still uses the
existing values `source` and `private-workspace`, but there is no second answer for the author to
keep synchronized with the shape.

`repositoryId` is the surviving spelling of the repository's own key, and `repositoryKey`
disappears with the file it lived in.

When a checkout has exactly one origin URL, readers compare its normalized repository key with
`identity.repositoryId`. A mismatch refuses the read and names both values and both sources; it
does not choose which one is true. A fork whose origin intentionally names another repository
writes that exception once as `identity.originRepositoryId`. No `.git`, no origin, and several
origin URLs are distinct `unverified` results, never fabricated mismatches.

`schemaVersion` is required and is an integer, `1` for this file — a new name starting its own
count. A version this package does not know is refused by name, printing what was found and what
is accepted, so the next change is a refusal rather than a parse producing nonsense.

### Derived values stay absent

`identity.project` is absent when it equals `identity.repositoryId`. The key already identifies
that standalone product; repeating it produces a field that carries no new fact.

The checker defaults `documentationRoots` to `docs`, `backlogRoots` to `docs/backlog`, and
`referenceFields` to `related, depends-on`. Writing those exact arrays as plain values is refused.
Intentional pinning uses `{ values, reason }`, so a reader can distinguish a decision from a copied
default. Non-default arrays remain the compact form.

### Fractal backlog roots

`layout.backlogRoots` accepts `*` only as a complete path segment. A pattern expands to matching
directories that contain at least one backlog stage. The contract report prints the concrete roots
it inspected, and refuses a pattern that resolves to none. A matching directory without a stage is
ordinary content, not an empty backlog root.

### Executor identity belongs to the repository's convention

`rules.executorIdentity` declares the signature separator and regular expressions with one named
`address` capture. Spelling drift compares parsed harness, model and address. A different address
is a different executor; a different model is a different recorded run. Without this declaration
the package makes no guess from shared words or substrings.

### The adapter is written once, on purpose

`inspectBacklogContract` takes a flat settings object and will keep taking one: it is a public
API, its caller may be a command line, and a section is meaningless to a caller passing one
override. The declaration is sectioned; the mapping between them is one explicit function with
the precedence stated — an argument overrides the declared field of the same name, nothing
overrides a whole section.

That mapping used to be free, because the declaration schema was *derived* from the input schema
by `omit().partial()`. Deriving it is exactly why the file was named after that one reader. The
adapter is the price of the file no longer belonging to a single consumer, and it is paid in one
place rather than by every reader.

### `domain`, and what actually protects it

`client`, `finance` and `orderSource` are typed here and their values live in the repository. The
schema cannot police who may carry them: a refusal in this package runs when a checker runs, which
is after the commit, and any rule keyed on a self-declared field is defeated by writing that
field. Claiming otherwise would be a guarantee the design cannot give.

What is enforceable is that `domain` never travels. The declaration is copied into a temporary
file when requirements are inspected against a synthetic root, and that copy is a denylist — it
strips two known fields and carries everything else. It becomes an allowlist carrying only what
the requirement checker needs, so the most sensitive fields in the document cannot leave it by
default.

Which repositories may hold `domain` at all is a question about repository visibility, and
visibility is not a fact a repository can assert about itself. It stays where it already lives:
the publication gates of the repository concerned.

### One refusal, not a third

"A declared root must exist in the tree" already ships, over the content inventory. It is not
reimplemented for the merged declaration; the merged declaration feeds the reader that already
has it. A third copy of the same idea is the shape this decision exists to remove, and this
package already carries two.

The refusal also stays a claim rather than a blanket rule: a root that is declared must exist, a
root that is merely defaulted says nothing, and a repository that keeps its backlog elsewhere and
declares nothing is not accused of anything.

### Breaking, once, with a tombstone

Both old names are refused rather than read, by the function that reads the declaration, by
throwing. Placing the refusal anywhere else leaves three callers seeing "no declaration",
applying defaults and reporting green over vanished requirements — the "green under the caller's
defaults" that this contract keeps finding. A repository carrying only an old name is told which
file to write and which two fields changed name.

A transition period reading either name would be a second name for one thing, so there is none.
The refusal is itself the migration instruction, and it arrives the moment a repository takes the
new package rather than silently later.

## Consequences

- Nine repositories carry `.backlog-contract.json` and eight carry `quality.config.json`; the
  overlap is not total, so roughly a dozen repositories write one new file and delete one or two
  old ones. Their owners do that in their own repositories.
- A paired source carries no declaration **for the pair**: the relation is written once, by the
  private half, and an aggregator rejects two private halves naming the same source. It may still
  carry a declaration **for itself**, and this repository is the case that settled it — the source
  half is public, and its `.repository.json` is where `quality:policy` reads rule adoption and
  import boundaries to compile a linter configuration. Deleting that file to satisfy the pair takes
  the source's own gate down with it, and the pair block cannot hold those rules instead: they are
  read in the source checkout, by the source's own tools, where the private half is not present.
  The two documents answer different questions — the pair block says what an aggregator needs about
  a repository it will never open, the source's own file says what its tools need — so both may
  exist and only a disagreement about the facts they share (policy, documentation root) is refused.
- One consumer test reads the declaration by hardcoded name and asserts on a synthetic
  declaration; it changes the name, adds `schemaVersion`, and moves two fields into sections.
- Thirty-one fixtures in this package's own tests carry the old name and are rewritten, not
  deleted. The one test that would catch a declaration silently not being read asserts only that
  an unrelated finding is present; it is rewritten to assert the declared rule took effect, since
  otherwise the edit that creates that bug is the edit that silences its detector.
- The CLI operation names are not renamed in this pass. A consumer's release configuration wires
  gates to them by name, and the file name is what this decision is about; renaming the operations
  is a separate break with its own migration.
