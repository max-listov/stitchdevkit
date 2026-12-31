---
title: Repository passport
description: The current form of `.passport.json` — what it holds, why the document is called a passport, why superseded filenames are refused and where the boundary between the schema and the reading lies.
type: architecture
status: active
created: 2026-09-15
updated: 2026-12-29 10:05 +04:00
---

# Repository passport

## Why a passport

The file began as a description of the repository: a key, documentation roots, backlog rules — and
was called `.repository.json`. Today it names the product and its name, this repository's role in
the product, the successor, the client, the money, the order registry and the sites. It is a
document about the whole product, and the word `repository` narrowed it to technical configuration.
A passport is what a product presents itself with, and it is exactly this presented form that the
collector, the hub, the content inspection and the release read.

The name stays hidden (`.passport.json`): it is metadata of the checkout root, and its place is
among the other dotfiles, not on the first screen of the README.

### Superseded file names

`.repository.json`, `.backlog-contract.json` and `quality.config.json` are on `SUPERSEDED_PASSPORT_FILES`
and are **refused rather than read**. Every repository declares itself solely in `.passport.json`.

Superseded filenames are refused rather than dual-read: compatibility by dual-reading creates a second
name for one thing, which is the defect the passport exists to end. Silently ignoring a superseded name is
more dangerous than refusing it: readers treat "no declaration" as defaults and report green over rules that
stopped being read.

## What the file answers

One file at the repository root answers the questions that used to live in two configurations and in
consumers' registries: what this repository is, how it is laid out, which rules it keeps and which
product it carries. The decision that introduced the file is `docs/decisions/2026-09-09-a-repository-declares-itself.md`;
the current form is described here.

## Two halves of the module, and why there are two

| module | what it holds | what it pulls in |
| --- | --- | --- |
| `stitchdevkit/quality/backlog/browser` | browser-safe schemas and constants, including `PassportSchema`, `PassportCatalogSchema`, `PassportRulesSchema` and `PASSPORT_FILE` | only `zod` (zero `node:` imports) |
| `stitchdevkit/quality/passport` | reading the file, presentation asset verification, matching identity against the origin, layout/domain/rules schemas and derived values | `node:fs`, `node:child_process`, `node:path` |

The boundary exists because a consumer reads the declaration on the Node side, while it carries the
passport schemas into a package that is built **for the browser as well**. While the
schemas lived only next to the reading, importing them pulled `node:child_process` and `node:fs` into the
browser bundle, and the consumer was left carrying the blocks as unchecked JSON with a type taken by
`import type` — a contract on one side of the boundary and prose on the other. Research drew the same
boundary earlier (`research-contract-schema`).

The internal modules stay split the same way: `passport-schema.ts` and `repository-layout-schema.ts`
carry pure Zod schemas and defaults, while `passport.ts` and `repository-layout.ts` resolve files on
disk; the public package exposes the browser-safe subset through `stitchdevkit/quality/backlog/browser`
and the full Node passport surface through `stitchdevkit/quality/passport` (see
`packages/sdk/CONSUMER_BREAKING_CHANGES.md` for past subpath consolidations).

## Who is refused by a declaration

A rule leaves the passport when the suite takes it over, and every release may do that. Who is told depends on
whose document is being read.

- **The repository itself is refused**, with what to delete: `readPassport`, `devkit quality backlog`,
  `inspectBacklogContract` and `devkit quality check`.
- **Everybody else passes over a repeated or retired rule**: `readPassportForCatalog`, the task cards, and whatever checks or
  writes one document (`inspectDocumentBody`, `inspectDocumentBlocks`, `appendParticipant`, `stampDocument`,
  `inspectBacklogClassification`). A task can be handed to a repository that has not updated yet.
- **A key the reader does not know is refused by the repository itself and passed over by a catalog**, in
  every section and at any depth (since 0.337.0). A repository adds a field the day it updates, and the
  programs that list it stay on the version they have. A change that gives a known key another meaning
  comes with another `schemaVersion`, and that is refused by both.
- **An `about` or a `presentation` written wrong is refused by the repository itself and read as absent by a
  catalog** (since 0.337.0). These two sections only show the project: a description that is too long must not
  take away the name of the repository and the roots of its documents.
- **Any other declaration of the wrong shape is refused to both.** A zone nobody can read refuses the stamp and names its field.

## Sections

- `identity` — `repositoryId`, `project`, `productName`, `role`, `originRepositoryId`,
  `supersededBy`, `policy`
- `layout` — `documentationRoots`, `backlogRoots`, `surfaces`, `ruleFiles` (`files` and `linkRoots`: rule files and the roots under which every path in backticks must exist; checked by the `rule-links` mode)
- `rules` — backlog requirements, the rule threshold, plugin acceptance, `workspaceVersions` (allowlist of independent workspace release lines allowed to declare `"version"`), `dependencies.pin` (declarative dependency version pins with mandatory `reason`, globally as `<pkg>` or workspace-scoped as `<workspace-rel>:<pkg>`, consumed by `devkit deps upgrade` and validated by `devkit quality check` and `devkit doctor`), `dependencies.tarballs` (signed GitHub Release sources for `file:` tarball dependencies: `repository`, `asset` template holding `{version}` once, optional `tagPrefix`, and mutually exclusive `publicKeyPem` or repository-relative `publicKeyFile`, verified against Ed25519-signed `SHA256SUMS` + `SHA256SUMS.sig` by `devkit deps upgrade` and validated on disk by `devkit quality check` and `devkit doctor`; because `DependenciesPolicySchema` is strict, upgrade fleet catalog readers running `PassportCatalogSchema` before adding `rules.dependencies.tarballs` to a repository passport), boundaries (`boundaries.restrictedImports` — the repository's own forbidden imports: `group`, `message`, `except`; materialized together with DevKit's own prohibitions)
- `domain` — `client`, `finance`, `orderSource`
- `presentation` — optional versioned icon token, repository-owned image, and/or compact display `shortName`
- `source` — the paired source of a private half
- `pairedRepos` — an optional list of paired repositories (`repositoryId`, `relation`, optional `policy` and `reason`) whose contracts and checks go together with this repository

### `pairedRepos` — declaring paired repositories and the rollout order

`pairedRepos` sets an optional list (1–32 entries) of paired repositories whose contracts, schemas or
gates must be checked together with this repository:
`{ "repositoryId": "owner/repo", "relation": "source" | "private-workspace" | "acceptance-stand" | "product-companion", "policy"?, "reason"? }`.
It uses the same vocabulary of roles, `RepositoryRoleSchema`; local filesystem paths are forbidden
(only the `owner/repo` key is written). The schema rejects a self-reference (`repositoryId === identity.repositoryId`),
duplicates, the contradictory combination of `relation: "private-workspace"` with a non-private
`policy`, and a conflict with the `source` block.

Naming a repository already discloses it. So a declaration that is not private (`identity.policy` is
not `own-private` and there is no `source` block) must say of every pair that it is publishable:

| declaration | admissible `policy` of the pair |
|---|---|
| `public-source` or no policy declared | only `public-source` |
| `own-private` or a `source` block is present | any |

A client source repository never declares `identity.policy: "client-source"` in its own
`.passport.json`: `PassportSchema` refuses that field so internal client classification is never
shipped inside a client repository. Instead, the client source keeps a minimal `.passport.json`
without `identity.policy`, and its paired private workspace declares `source.policy: "client-source"`.
During rollout, `PassportCatalogSchema` remains tolerant of legacy `identity.policy: "client-source"`
entries so unmigrated client repositories do not drop out of fleet catalogs while their own
passports are updated.

To prevent private workspace identifiers from leaking into a paired client source repository
without storing a list of private names inside the client tree, run
`devkit quality client-source-names` (or import `inspectClientSourceNames` from
`stitchdevkit/quality/policy`) from the private workspace. It derives private repository keys
(`identity.repositoryId`, private `pairedRepos`, and optional `--private-keys`), `<repo>/<top>`
paths from the private tree, and dated document names (`YYYY-MM-DD-*.md`) under declared
documentation and backlog roots, locates the paired client checkout by `source.repositoryId` (or
`--source <dir>`), and scans all client authored files (or explicit `[client-paths...]`) while
excluding system deployment prefixes such as `/srv/<repo>`. Clean runs exit `0` with counts only
and never print private names or write into the client checkout.

Refused: a pair without `policy` (`pairedRepos[i].policy`), a pair with an inadmissible `policy`, and
`relation: "private-workspace"` (`pairedRepos[i].relation`). An absent policy is not an answer:
without it, `{ "repositoryId": "acme/product-dev", "relation": "source" }` in a public passport
would name a private repository.

When `pairedRepos` is present, the `devkit quality backlog` and `devkit quality check`
checks print a non-blocking reminder line `paired repos: …` (in `check` it is not repeated if the
`backlog` step has already run). A catalog reader older than 0.337.0 refuses a passport with a section it
does not know, so `pairedRepos` is added only after such a reader knows the field.

### `rules.vocabulary` — the language tasks and journals are marked up in

The value is the name of a ready vocabulary (`"en"`, `"zh"`, `"ru"`) or an object of labels of the
repository's own language by canonical keys (`plan`, `acceptance`, `done`, `verified`, `moved`,
`rejected`, `slice` and the rest — the full list is in `backlog-contract.md`, "Markup vocabulary"),
plus `placeholders`:

```json
{ "rules": { "vocabulary": "ru" } }
```

The declaration is needed wherever DevKit reads a task body or an epoch journal: with `taskBodySince`,
`taskEvidenceSince` or `implementedRoleSince`, and with a journal directory. Without it the gate
refuses with `vocabulary-undeclared` and names the exact line when the corpus labels belong to one
ready vocabulary (`backlog --write` adds it), and the list of ready vocabularies otherwise. The key
lives under `rules`, which every release of the catalog reader reads loosely, so the declaration does not
drop the repository from a catalog.
A declaration of one's own with two keys of one group on the same spelling is rejected by
`PassportSchema` with the path `rules.vocabulary`.

### `rules.biomeProfile` and `rules.noBiomeProfile` — the lint rules of the code

A repository that declares what to scan says one of the two. `biomeProfile` is `"strict"` or `"core"`, and
`devkit quality connect` writes it together with the Biome configuration it needs. `noBiomeProfile` is the
reason a repository takes neither. With both, the passport is refused; with none, `devkit quality check` is.

### `rules.proseScripts` — the script documents and comments are in

Optional. `["Latin"]` makes `devkit quality check` refuse documents and comments written in another script; any Unicode script
name works, and several can be given. Without the key the language of the repository is nobody's business but its own
([quality/README.md](../../packages/sdk/quality/README.md#the-script-a-repository-writes-in)).

### `rules.requiredFields` — the fields a task must carry from a threshold

Each rule is `{ field, since, basis?, shape?, stages?, reason? }`. A non-empty `reason`
explains the repository's own rule in the text and JSON report. `since` accepts a real
calendar date (`YYYY-MM-DD`) or a timestamp (`YYYY-MM-DD HH:MM +HH:MM`); impossible days,
hours and offsets are rejected by the schema. `basis` chooses the task date the threshold is
compared with:

- `created` (the default) — the field must be carried by work written from the threshold on; the old
  backlog stays as it was;
- `updated` — the field must be carried by every open task edited from the threshold on, so it
  reaches the old backlog with each edit; a closed task is never edited and is not
  asked.

A task without the date the basis reads falls under the rule: nothing places it before the
threshold.

A passport declares only what the project adds. What the suite asks of every task it asks without a
passport ([what every task carries](./backlog-contract.md#what-every-task-carries)), and an entry that
repeats it is refused with the name of the field: the `title` and `description` of an open task, the
fields these replaced, and `created`, `updated`, `participants`, `category` and `priority`. The same
holds for `rules.headerFields` and the fields of the suite order. `devkit quality backlog --write` and
`devkit consumer-update --align` remove such entries and leave the rest of the file, comments included, as it was.
A shape the suite does not ask of a field is the project's own and stays.

A `category` and a `priority` that are present in `inbox`, `planned`, `in-progress` and `icebox` are
always checked against their vocabularies; a finding about a missing field names the vocabulary, and
`--write` does not choose the value. Making a field required is switched on after the board that
reads the backlog shows the field on the card. The vocabulary, the choice of a category, the order of
the header and the safe repair are described in
[backlog contract](./backlog-contract.md#task-category). The report prints the threshold and the basis
of each rule. `backlogLanes` is not accepted: tasks lie directly in the five canonical
stages, and the kind of work is expressed by the `category` field.

### `rules.requiredSections` — the sections a live task must have from a threshold

```json
"requiredSections": [
  { "section": "origin", "since": "2026-12-29 12:00 +00:00", "reason": "a task says who asked for it" }
]
```

`section` is a key of the vocabulary: `origin`, `why`, `result`, `plan` or `acceptance`. How the heading is written says
`rules.vocabulary`, which the rule needs. `since` and `basis` are those of `requiredFields`. `stages` names `inbox`, `planned`
or `in-progress` when not all of them are asked. Closed and frozen tasks never are.

The heading holds the bare name: `## Origin (a letter of June)` is not read as the section, and the refusal names its line.

One rule answers in `devkit task new`, `take` and `done`, `devkit doc check`, `devkit quality stamp` and `devkit quality
backlog`, as `missing-required-section`. A refused command writes nothing. `devkit task new` without a text writes the headings
of the required sections beside its own.

### `about` — what the project is, in one line

```json
"about": {
  "description": "Typed maps for small boats.",
  "site": "https://atlas.example",
  "documentation": "https://atlas.example/docs"
}
```

| field | what it holds |
| --- | --- |
| `description` | required: one line of English, up to 140 characters |
| `site`, `documentation` | optional `https` addresses without an account in them |

The section holds only what stays true between releases. A version, its date and the machines a
project runs on are measured, and a passport that names them is refused.

A pair of repositories writes it once, in the source: the private half needs none, nor does a stand or a companion.
`devkit quality check` offers a passport without the section the `description` of `docs/VISION.md`, or
says why that text does not fit; it refuses nothing for it. `devkit quality about` compares the line with
the description of the repository on GitHub and names both texts when they differ. It is a command of its
own because it asks the network.

A catalog reader (`PassportCatalogSchema`) older than 0.337.0 refuses a passport with this section. Update the readers first, then fill in the passports.
`describeProject` passes over a section it does not know, in every version.

### `presentation` — a portable face, not identity

`presentation` is optional and takes no part in `repositoryId`, in `project` or in release
identity. Version `1` accepts a namespaced token (`lucide:rocket`), a relative asset inside
the repository, a compact display label `shortName` (`1..32` characters without leading or trailing
whitespace, slashes, or control/invisible format/line-separator characters), or any non-empty combination. `shortName`
is strictly visual for tight UI surfaces (for example `"Tools"` alongside `identity.project: "acmetools"`
and `identity.productName: "AcmeTools"`, or `"DevKit"` alongside `identity.productName: "StitchDevKit"`);
`refinePassport` rejects `shortName` values that repeat `identity.productName` or the effective project key
(`identity.project`, or the `identity.repositoryId` leaf when `identity.project` is omitted). The token stays
data: the consumer itself decides which namespaces it can draw, and uses a fallback for the rest.

Because `ProjectPresentationSchema` is a strict top-level passport section (`z.strictObject`), upgrade
fleet catalog readers (`PassportCatalogSchema`), host-installed `stitchdevkit-node` (`apps` /
`presentationFromPassport` / sparse release trees), and local `stitchdevkit` packages to `>= 0.306.0`
before adding `presentation.shortName` to any repository's `.passport.json`; older readers reject the
unknown key and treat the passport or its presentation as unreadable.

The asset is limited to `.avif`, `.jpg`, `.jpeg`, `.png`, `.svg` and `.webp`, to 256 KiB in size and
to a real path inside the repository root. The reader checks the signature of a raster file; an SVG
admits only static markup without script, event handlers, embedded/external content, style and
external references; `xmlns` and `xmlns:xlink` declarations with the standard W3C addresses are
allowed, because without them an SVG does not open as an image.
The schema (`ProjectPresentationSchema`) and the file check (`readProjectPresentationAsset`, returning
the checked bytes and the `mediaType`) are both exported from `stitchdevkit/quality/passport`. The node reads the `presentation` of the active release's passport with a
narrow reader (`presentationFromPassport`) and shows the face in `apps list --json` and
`host-apps-snapshot` ([host-apps-operator.md](./host-apps-operator.md#the-face-of-a-deployment),
"The face of a deployment"); a sparse site release carries the image in its own tree. An old passport
without the section is parsed without adding the
field.

### From a directory to its project and face

A program that knows only a directory (a terminal session, a process, a run) asks
`describeProject(directory)` from `stitchdevkit/project`:

| field | what it holds |
| --- | --- |
| `project` | the product key, or `null` |
| `productName` | the name the product goes by, as `identity.productName` declares it: the directory's own checkout, then the project's `source`, then the first other checkout that declares one. Absent when none does; the key is not a name |
| `about` | `description`, `site` and `documentation` of the first checkout to declare them, in the same order. Absent when none does |
| `release` | the `repository` the project is released from, and its `visibility`: `public`, `private`, or `null` when the project does not say or the repository is a client's. It is what the passports declare (`source` of the working half, `identity.policy`), not an answer of the forge. Absent when no checkout names a source |
| `repository` | the repository the directory is a checkout of: its declared `repositoryId`, else its `origin` as `owner/name` |
| `checkouts` | the project's checkouts in one directory, by name: `dir`, `repository`, `role`, `current` |
| `presentation` | `icon`, `shortName` and `asset` (`sha256`, `bytes`, `mediaType`), or `null` |

**Whose a directory is.** The nearest directory upwards that holds `.git` is the checkout, and only the
passport at its root counts. The checkout belongs to its own `identity.project`. Without one, it
belongs to the project of a neighbour in the same parent directory whose `source.repositoryId` names
this repository: a public source says nothing about its private half, so the half speaks for the
pair. Neighbours that name different projects name none. A directory in no checkout that holds
checkouts belongs to the project every one of them belongs to. Nothing is inferred from the name of a
directory or a repository.

**Which face is shown.** The one of the directory's own checkout, then of the project's `source`, then of
the first other checkout by name. A checkout that belongs to no project shows its own, with `project`
`null` and no `checkouts`. A checkout that declares only a `shortName` gives way to one that
shows an icon or a picture. A refused picture leaves the icon and the name standing with `asset: null`.
The bytes are read separately: `readProjectPicture(directory, sha256)` answers `null` once the
project shows another picture.

**What a call costs.** A resident program may ask for every session on every pass. What was read is
remembered by the file's device, inode, size and change times, and `stat`, `realpath`, sibling halves
and resolved locations are held in a bounded short-TTL positive and negative cache (5 seconds by
default, capped at 4,096 entries per table) so repeated polls within the window execute zero `stat`
calls, read no content and start no `git`. Call `invalidateProjectCache(directory?)` from
`stitchdevkit/project` to drop cached TTL entries immediately after writing a passport, replacing a
picture or changing a checkout, or wait for the TTL to expire. An answer `git` did not give in time
is not remembered.

The reader is lenient where the repository's own gate is strict: a field it refuses counts as not
declared, and the rest of the passport stands. It covers checkouts only; a release tree has no `.git`,
and its face comes from the node (`presentationFromPassport`, above). The schemas of the answer are in
`stitchdevkit/project/browser`, without Node, for a client that receives the answer over a wire.

### From a machine to all its projects

A program that shows everything a person works on asks `describeMachineProjects()` from
`stitchdevkit/project`. One that cannot import the library runs `devkit projects --json`
(`machine-projects/v1`), and `devkit projects` prints the same for a person.

```ts
const machine = await describeMachineProjects({ near: directoriesOfSessions });
if (machine.status === 'found') for (const { project, dir, checkouts } of machine.projects) …
```

| field | what it holds |
| --- | --- |
| `folder`, `source` | the folder of the repositories, and whether the machine names it (`declared`) or it was `derived` |
| `projects` | each project once, as `describeProject` describes it, and `dir`, the checkout that stands for it: the project's source, else its first by name. Repositories no project claims follow, with `project: null` |
| `unread` | folders that could not be read, or hold more than 500 folders and so no repositories |

**The machine names the folder once**, for every tool on it: one line with an absolute path in
`/etc/stitch/projects`, beside its zone mark. `devkit projects folder <directory>` writes it. Without it the
folder is the one most of the repositories in `near` lie in, the current directory by default, so two
programs that work in different places may answer differently: name it on a machine more than one of them
reads.

**What is a project there.** A folder with a `.git` directory, up to three levels down: the repositories, the
folders of projects that hold their checkouts, and a folder of such folders above. A folder without Git that has
`docs/backlog` is listed as it is. A second worktree, whose `.git` is a file, gives no second project,
and links are not followed. Checkouts of one project in two folders are one entry.

**The home folder** is never derived, nor anything above it. On macOS it is refused by name too
(`folder-is-home`): a look into its Documents or Downloads asks the person for access.

An answer that cannot be given is `status: 'unknown'` with a `reason` and a `detail`, and never an empty
list. A resident program may ask on every pass: a call that finds nothing changed asks only `stat`.

### Who reads `identity.repositoryId`

This file has several readers, and that is exactly why there is one parser. Besides the lint
adaptation and the backlog check, the release engine reads the declaration: `repositoryId` is sealed
into the release's `runtime-manifest/v1`, and from there the key goes into the host catalog,
`node-targets-read` and the rows of `host-apps-snapshot` — so that a consumer links a process on a
machine to a project without keeping a vocabulary of its own. The engine reads this field from the
prepared release tree itself — narrowly, because importing this package would put it on every
node — and the two readers are kept in step by a gate that reads one declaration with both. A release
from a tree without a declaration refuses by the file's name. Details are in
[production-runtime-manifest.md](./production-runtime-manifest.md).

### `identity.role` — only where the form does not answer by itself

The role is derived from the form, and the derivation has exactly two outcomes: a declaration with a
`source` block is a private half, one without it is a source. An acceptance stand and a product
companion are neither: the first exists to check the product's platform, the second is used by the
product but is not its source. Derived as `source`, they told the aggregator that one product had
several sources. So the role is declared when the form cannot say it, and is derived in the other
cases — `declaredRepositoryRole` answers with one value.

`role: source` and `role: private-workspace` are **rejected**, and this is the original reason the
field did not exist at all: a written answer to a question the form already answers is a second copy
that has to be kept in agreement. Exactly the two roles the form cannot say can be declared.

### `identity.productName` — a name for a person, the key stays a key

`project` identifies the product and stays opaque: two repositories meet on it. The display name is a
different thing, and a consumer that kept its own registry for this one field kept a registry for one
field. Refused: a name that repeats `project` (the same tautology as `owner: <this repo>`), and the
name of a product the repository has not declared membership in.

### `identity.supersededBy` — the one leaving speaks, not the one arriving

A successor does not know what it replaced, so the repository that was replaced names it. There is one
refusal: `supersededBy` equal to the repository's own `repositoryId` would say that the repository
replaced itself.

### `domain.sites` — which names the product serves

Owning a domain is a fact of the product, like the client and the finances. A consumer collecting the
fleet's traffic kept the same thing as a list of six domains of its own, and the list had already
drifted from the live one: one entry named a version of the product that had long been replaced.

A host name and nothing else: no scheme, no port, no path. This is not a service address but the name
by which a consumer links a log line to the product. An object rather than a bare string, because a
site may later get something more, and a list of strings that has had to grow turns into a second form
next to the first; no more than one field has been invented today.

Every site has an environment: `environment`, a required field, a word from the same vocabulary a
deployment is named with (`production`, `development`, `preview-<n>`; the form is `[a-z0-9-]+`). A dev
domain and a production one differ by a field, so a consumer summing traffic or binding a check gets
one declaration instead of a second copy of the list of its own.

The environment is **not guessed** and not read as `production`: the passport rejects a site without
one, and the refusal names the domain (`domain.sites.<n>.environment (site <domain>)`). A placement
without an environment is all the more impossible: no deployment can refer to it.

A site may name a **placement**: the role that answers on that name.

```json
{ "domain": "api.example.app", "environment": "production", "target": "backend" }
```

`target` is the id of a runtime target as the release configuration names it. The port that role
listens on is **not** the passport's, and not the release configuration's either: the node issues it
from its range (the setting `app-ports`, otherwise the range its reservation registry holds),
keeps it across releases through the reservation it filed for the role's port variable, and refuses a
conflict by name. The route to the role points at that issued port.

A site of a product that already runs may name the port it is served on today:

```json
{ "domain": "api.example.app", "environment": "production", "target": "backend", "port": 3061 }
```

Ports do not change under a running product. The first release of a deployment the node holds no
reservation for **adopts** that port: from the site's `port`, or from the upstream of a route the node
itself holds for this deployment and name (`runtime/routes.json`). The port is reserved when it is free
or already this deployment's; when another deployment, an external occupant, a runtime lease or a
quarantine holds it, the release is refused with `deployment-port-adoption-refused`, naming both owners
and the command that shows them, and no other port is issued in its place. A site port and a route port
that disagree are refused with `deployment-port-adoption-ambiguous`, not chosen between. Only a role
served on no port is issued one from the range. Once the node holds the reservation, the reservation
is the port: a different number in the passport changes nothing and is reported as a discrepancy. A
`port` without a `target` is refused (`domain.sites.<n>.target`, `runtime-route-placement-unreadable`):
a port with no role tells the node nothing to adopt it for.

`apps ports-reconcile <dir>...` runs before a rollout and changes nothing: for every site of the
passports under the given directories it prints the passport port, the registry's holders, the node's
route, the loopback ports nginx proxies the name to (`nginx -T`), and what the next release does with
the port (`adopt`, `keep`, `held`, `issue`, `files`, `refuse`, `ambiguous`), marking each discrepancy.
The case it exists for is a name nginx serves on a port that neither the passport nor a node route
names: the first release would issue a new port and move the product, and the line says which `port`
to add to the site.
A site without a placement stays lawful: the product answers on names this fleet does not host —
client servers, redirects, `www.` aliases.

Why the domain is here and the port is not: a measurement of one product on 16 September — the port
was written in nine places across one repository and two machines (`.env.example`, `.env`, two
`ecosystem*.cjs`, release probes, `portEnv`, nginx on two machines by hand, the process's `-p`
argument), the domain in four. The domain is a fact of the product, so it has one place, here. The
port is a fact of the node that runs the product, so it has one place there. The site's `port` is
not a second statement of it: it is read once, as where a running product is served before the node
holds anything, and after that only as a discrepancy.

A page and an API are one kind of entry. `api.school.example.com` is a name the product answers on,
and that is all the list asserts; what to expect at that name is known to whoever knocks on it, and a
self-declared `kind` that nobody reads would be invented data about the product.

The vocabulary of environments is written in two packages, because they cannot import each other: the
node binary is built from the release engine. They are kept in step by
`packages/sdk/release/test/a-site-names-the-environment-a-deployment-does.test.ts` — it reads one word
with both schemas and fails on the first one they disagree about.

A repeated domain within a declaration is rejected, not collapsed: two entries about one host are not
a choice between them, and a reader that silently drops the duplicate hides the edit that produced it.
The key is the host itself, and the environment is not part of it: one name answers in one
environment, and one host under two environments is the same mistake dressed as a distinction.

A client site is **not marked**: that follows from the declared `domain.client`, that is, from the
same fact one level up. A mark on every site would be a second place for one fact, and the two would
drift at the very first edit of one of them.

### `domain.placement` — which halves of a placement the product does not have

The placement of an application consists of two halves: the **ports** its roles listen on (the
`environmentNames.ports` names in the release configuration, each issued a port by the node), and the
**routes** to it (`runtimeManifest.routes`). An empty half reads as "forgotten": a long-polling bot
that listens to no one and a webhook someone forgot to declare are indistinguishable from outside. So
the absence is declared in words:

```json
{ "placement": {
  "ports": { "notApplicable": "a long-polling bot: the process listens on no port" },
  "routes": { "notApplicable": "no incoming connections: the product has no domain" }
} }
```

The reason is required and is written for the fleet reader who will compare it with the product. A
release of an application with a runtime manifest refuses with `application-passport-incomplete` when
a half is neither declared nor declared not applicable, and when it is declared and named not
applicable at the same time; the refusal names the half and both ways to close it. The check runs in
`release:check` before the tag and on admission of a candidate on the node before anything is handed
to it; a retained rollout and a rollback do not repeat it. A hosted site is a route, so the passport
parser rejects a `placement` that denies the routes while a site is hosted.

The node carries the reasons into the manifest (`notApplicable`), into the catalog and into the
answers of `node-ports-read` and `node-routes-read` (the `notApplicable` field: the deployment
identity and the reason): a fleet consumer shows "not applicable: reason" instead of "not declared".

The release reads this field with its own narrow reader, like the repository key and the sites; both
readers are kept in step by `packages/sdk/release/test/a-release-names-its-repository.test.ts`.

### `domain.channels` — what the product writes to its audience with

Channels are a fact of the product, and a consumer running the fleet's campaigns kept them as a list
of its own; the list had already drifted: a channel was labelled with a nickname instead of the
product's name. So **a channel has no name** — it is named by its product.

```json
{ "id": "bot", "medium": "telegram", "bot": "example_bot", "writesTo": "project-users", "engine": "ready" }
```

- `id` — a key inside the product (`[a-z0-9-]+`) that a consumer hangs a campaign on; a repeat is
  rejected at the repeat.
- `medium`: `telegram` · `email` · `paid`.
- `bot` — a username without `@`, only for `telegram`; for `telegram` with `engine: ready` it is
  required, because a bot sends there. A channel without an engine may not have a bot yet.
- `writesTo`: `project-users` · `project-owners`. A platform that writes to the owners of the projects
  built on it reaches other people than a product writing to all its users, and the audience is
  counted differently.
- `engine`: `ready` · `missing` — whether there is anything to send with today.

There is no advertising opt-out field: in the fleet, advertising reaches everyone, and no bot offers
to unsubscribe — the field would ask about something that exists nowhere. A passport with `optOut` is
rejected as with any foreign key.

### `domain.offer` — what the product sells and what holds it back

`sells` — what it sells, in one phrase; `kind` — the kind of product. Both describe the product and
can be read by anyone. `blocker` (what holds it back) and `lever` (what moves it) are an opinion about
the current state, so they carry the date of the record:
`{ "text": "…", "recorded": "YYYY-MM-DD[ HH:MM +HH:MM]" }`. A reader takes an undated opinion for a
fact, and a spring "held back by payment" is not a fact in autumn. An empty `offer` is rejected: it is
not a statement.

`blocker` and `lever` are an internal assessment, and **they do not reach public source**: the schema
accepts them only in a declaration that itself says it is private — `identity.policy: own-private` or
the `source` block of a private half. An absent policy is not an answer, and a guess here would publish
what the product thinks of itself. For a public product they live in the private half.

One product then speaks about itself in two files: the consumer reads both halves with the declaration
schema and decides itself how to merge them.

> Historical note: DevKit provides no merge — it had no consumer, and the function was removed together
> with the former `stitchdevkit/quality/passport-offer` subpath.

### `domain.orderSource.registry` — where the orders themselves lie

`channel` names how work arrives, not where it is recorded. The path is inside the repository: an
absolute one would be a statement about somebody's machine. The field is optional, because a channel
without a file is a real state, not an omission.

## Decisions over a set of declarations

None of them is answered by a declaration about itself: the second claimant is by definition in another
file.

- `conflictingPairedSources` — two repositories that declared themselves the private half of one
  source, and disagreements of a pair with the source itself on policy and documentation root.
- `conflictingProductSources` — two repositories that declared themselves the source of one `project`.
  Only those whose role is `source` count: a stand and a companion name the product on purpose, and
  both roles exist precisely for this distinction.

## What protects `domain`

The check here runs after the commit, and any rule whose key is a self-declared field is defeated by
writing that field. Something else can be ensured: `domain` does not travel. The copy made for a
synthetic root carries only what the requirements check needs, and carries it **by enumeration**,
not by a list of exclusions — otherwise the next field added would travel out by default.

## Narrow quality declarations

`rules.virtualModules` declares an exact virtual specifier and a repository-relative provider,
bundlerConfig and declaration. The import guard checks the direct runtime import of the provider from
the config, the exact ambient module and the common package boundary. The declaration does not run the
bundler and does not replace build/typecheck. Unknown virtual imports do not become npm dependencies
or aliases.

`rules.ownerAcceptedHistory` stores an exact SHA256-bound decision of the owner about an unknown
historical authored entry, keeping the original finding in the report. There is no broad waiver for
new entries or other rules. The full contract and limits are in the quality README and the backlog
contract.

`rules.documentTimeZone` — the IANA zone in which `stamp` writes the document stamps of this
repository, ahead of the owner file and the system zone. A corpus with a convention of its own
(a client's, a shared one) declares it, not according to where the writer is. A zone the runtime does
not read rejects the passport in the repository's own reading (`PassportSchema`) by field; the
catalog of other repositories' passports checks only the form of the string, because it stamps nothing
itself and must not lose a repository over a name its zone data does not know. DevKit before 0.279.0
reads `rules` strictly and rejects a passport with this field.

`rules.strictSignals` — an optional profile of strict signals for collector repositories and
projects that read external untrusted data (`{ "externalReaders": [...], "collectors": [...] }`,
repository-relative prefixes; an empty object `{}` is rejected by the schema). Without this field the
`strict-object-on-external-reader` and `unexplained-collector-fallback` rules do not run and produce no
refusals on existing projects. The profile judges `.ts`/`.tsx`/`.js`/`.jsx`/`.mjs`/`.cjs` sources
under the declared prefixes; it does not touch `.d.*` declarations or test files (`*.test.*`,
`*.spec.*`, `__tests__/`, including inside the prefixes).

Every prefix must judge at least one non-test source under `rules.scan.roots`. Otherwise
`evaluateQuality` and `devkit quality check` refuse, naming the field
(`collectors[0] "src/colector"`): a typo or a path outside the roots would otherwise leave the rule
switched on and silent forever. The form of a prefix is checked by the schema and its existence by a
check of the tree, because the schema does not see the tree.

Inside `externalReaders` the `strict-object-on-external-reader` rule blocks `z.strictObject()` /
`strictObject()` / `.strict()` on Zod schemas, except those justified by a
`strict-external: <reason>` comment. Inside `collectors` the `unexplained-collector-fallback` rule
blocks `?? []`, `|| []`, `?? {}`, `|| {}` and `catch` / `.catch(...)` / `.then(..., onRejected)`
that collapse a failure into `[]`, `{}`, `null`, `undefined`, `void 0` or a bare `return;`. Only an
attached `tolerates: <reason>` comment excuses it; a JSDoc, a linter directive or a `TODO` nearby is
not a reason. A bare empty `catch {}` remains owned by `silent-catch`. The field lives inside `rules`,
where the catalog reader (`PassportCatalogSchema`) passes over a key it does not know.

`rules.i18n` — the message catalogs whose locales must hold the same keys
(`{ "catalogs": [{ "root": "packages/frontend/messages", "reference": "ru" }] }`). A catalog is
`<root>/<locale>/<name>.json` or `<root>/<locale>.json`; `locale-key-parity` compares each locale's
keys, flattened to dotted paths, with the reference locale, or without one with every key any
locale holds. A catalog of fewer than two locales, or a reference it does not hold, is refused when
the check runs. DevKit before 0.313.0 reads `rules` strictly and rejects a passport with this field.
