---
title: Release history
description: Every release a machine made, kept without a term in one short record, and how other keepers hand theirs over.
type: architecture
status: active
created: 2026-12-26 18:19 +00:00
updated: 2026-12-30 17:23 +04:00
---

# Release history

A machine keeps one short record of each release it made, for as long as the machine exists. Deployments and
publications are both in it, the failed ones too. So are the deployments it launched onto other machines, and
everything it takes from the machines it was told to, as [copies](#copies-of-the-releases-of-other-machines). What takes room (the events of a release, its evidence,
its logs) has its own terms and is removed by them; the record stays.

## Reading it

```bash
devkit release-history                                   # the newest, and how many there are in all
devkit release-history --project shop --outcome failed --since 2026-11-01
devkit release-history show <id>                         # one release with what went into it
```

| Option | What it asks for |
|---|---|
| `--project <id>` | the releases of one project |
| `--kind deployment` or `publication` | what was put on this machine, or what was given to a registry |
| `--outcome <name,name>` | `verified`, `failed`, `rejected`, `abandoned`, `superseded`, `rehearsed`, `no-op`, `running`, `not-launched`, and `unknown` for a copy that lost its machine |
| `--version <v>` | the releases of one version |
| `--since`, `--until` | the time they started: from this instant, and before that one |
| `--node <name>`, `--all-nodes` | the releases of another machine this one keeps, or everything. Without them the command lists its own and its copies |
| `--limit`, `--cursor` | a page of up to 500, and the next one |
| `--after <mark>`, `--after start` | what changed since the mark of an earlier page, or everything |
| `--json` | the page as `release-history/v1` |

A page says four things besides its releases:

- `total` counts every release that answers the question, not the ones on the page.
- `oldestAt` is the start of the oldest of them.
- `mark` is how far the history had come when the page was read.
- `completeSince` is the instant from which nothing is missing. It is the hour the history began. What is
  older is what the journals still held at that hour and what was handed over. A journal that lost records
  before the history read them moves the date forward, and the service log says `release-history-gap`.

From a program, on the machine itself:

```ts
import { readNodeRelease, readNodeReleases } from 'stitchdevkit/release/run-observation';

const page = await readNodeReleases({ project: 'shop', outcomes: ['failed'], limit: 100 });
const [release] = await readNodeRelease(page.releases[0].id);
```

`readNodeRelease` answers with a list, because one invocation may publish several packages under one number.
The history is read by the account that owns the state of the node, root on Linux.

## Reading it from another machine

`node-release-history-read` of the service `stitchdevkit.node-observation` answers with the same page over
StitchWire, deployments and publications alike. The read socket of the node answers it too. A caller that may
read the service may read this; nothing is granted anew. A node that serves it names it among the
capabilities of `node-snapshot-read`.

```ts
import { createNodeObservationWireDelivery } from 'stitchdevkit/release/read-only/wire-client';
import { createNodeReadOnlyClient, readReleaseHistoryPage } from 'stitchdevkit/release/read-only';

const client = createNodeReadOnlyClient({
  delivery: createNodeObservationWireDelivery({ client: wire, target: 'node-1' }),
});
const newest = await readReleaseHistoryPage(client, { limit: 50 });
```

The input has the options of the table above by the names `project`, `kind`, `outcomes`, `version`, `since`,
`until`, `node`, `allNodes`, `limit`, `cursor` and `after`, and six more:

- `copies: true` asks for its own releases and its [copies](#copies-of-the-releases-of-other-machines).
  **Without it only its own are answered**, so a reader that takes every release for one of the machine it asked
  stays right. A node before 0.338 refuses the field; `allNodes: true` is known to every node.
- `id` asks for one release by its number, whichever machine made it. A deployment of the machine that is asked
  then has `logs`: the references its receipt (`receipt`, with `node-release-receipt-read`) and its whole log (`log`,
  with `node-release-live-log-read`) are read by, each `null` when there is none. The log begins with the build made
  ahead for the release and has every attempt in order, while the release goes on and after it ended. A node that has
  them names `release-logs` among its capabilities.
- `texts: true` puts `purpose`, `contents`, `workItems` and `commits` into each release, which makes it the whole record.
- `failureNotes: true` puts [why releases failed](#why-a-release-failed) beside them. It is asked of a node whose
  capabilities name `release-failure-notes`; an earlier one refuses the field.
- `upcoming: true` puts [what waits for a release](#what-waits-for-a-release) beside them, of a node whose
  capabilities name `release-upcoming`.
- `packages: ['kit', '@kit/tui']` puts [who uses these packages](#who-uses-a-package) beside them, of a node whose
  capabilities name `release-packages`.

There are two ways to read, and `cursor` and `after` are never given together:

| What is wanted | What to ask |
|---|---|
| A list to look at | no `after`; `nextCursor` of a page, given back as `cursor`, asks for the next one, and `null` ends the list |
| A copy that keeps up | `after: null` at first, then the `mark` of each answer as `after`, until a page is empty; later the last mark again |

With `after` the oldest change stands first, and `total` counts the changes that are left. A release comes
again each time it says something new: a running one when it ends, an older one when it is handed over. A copy
keeps one release for each `id` and `identity`. The `mark` of a list may be given as `after` as well.

A mark holds for as long as the history does: restarts and updates of the node keep it. `continued` says
whether the answer went on from it. `false` is a mark another history gave, or this one before it was put back
from a copy: the answer then begins with the first change, and a copy made from the old mark is made again. It
is `null` when no mark was given. A machine that keeps no history yet answers `mark: null` and
`completeSince: null`.

A page holds up to 500 releases and ends earlier when they weigh more than 384 KiB.

## What a record holds

The number is the invocation of the release, the one its journal, log and receipt carry.

| Fields | What they say |
|---|---|
| `id`, `kind`, `identity` | which release, of what, and where to |
| `version`, `tag`, `sha`, `previousSha` | what was released and what stood before it |
| `outcome`, `stage`, `reason` | how it ended, where it stopped and why |
| `actor`, `command`, `attemptNumber` | who started it and how |
| `startedAt`, `finishedAt`, `durationMs`, `stages` | when, how long, and how long each stage took |
| `publishedAt` | when the version of a publication came out; `null` while it has not, and when its publisher does not say |
| `pausedBefore` | the stage a release made in parts goes on with; its `outcome` is `running` meanwhile ([release-observation.md](release-observation.md#a-release-made-in-parts)) |
| `availability` | how long the service did not answer: `status`, and `interruptionMs` as an upper bound |
| `timing` | `gateMs`, `buildMs`, `publishMs`, `deployMs` and `totalMs`; `scope` says whether the total is of the pipeline or of the deployment alone |
| `migrations` | `status`, `count` and `names` of what the database was given; `reason` when they were not counted |
| `recovery` | what was done after a failure, such as `rolled-back` or `manual-required`, and the `reasons` |
| `commitSubject` | the first line of the commit |
| `commitCount`, `commits` | how many commits it brought since `previousSha`, and the newest 200 of them as `{ sha, subject }` |
| `liveLog` | the reference the log of a running deployment is read by with `node-release-live-log-read`; `null` once it is over. A [signal](release-observation.md#a-release-that-arrives-without-asking) carries it as well |
| `cwd` | checkout root the release was conducted from, when recorded |
| `repository` | `owner/repo` repository slug the release belongs to, when recorded or verified from release evidence |
| `releaseUrl` | confirmed HTTPS URL of the release page (such as a GitHub Release), when recorded or verified for a GitHub publication |
| `purpose`, `contents`, `workItems` | what it was for, the changelog of each unit and the tasks |
| `node`, `transferred` | another machine's name, and who handed the record over |
| `copy` | present when the record is a copy: `launchedFrom`, this machine when it launched the release, `heardAt` and `lostAt` |

`reason` is `null` for a failed release whose journal never said why; the stage it stopped at is still there.
`durationMs` of a release made in parts has the time between them in it; `timing.totalMs` has the stages alone.
What nobody measured is `null`.

The commits are read where the release was made, once its repository has them: from the repository of the
deployment, or from the checkout a package was published from (`cwd`). `previousSha` of a publication is the
version of the package that came out before it. `commitCount` is `null` for the first release, for a way back and
where the repository is gone; a record of DevKit before 0.338 has no such field until its machine reads it again.

A list carries `summary` in place of `purpose`, `contents`, `workItems` and `commits`.

## Why a release failed

The journal of a failed release says at which stage it stopped and what the tool printed. Whoever finds out the
cause writes it down, on the machine that has the release:

```bash
devkit release-history note <id> --cause "The registry refused the token: it expired on Monday" \
  --action "The token is renewed by a timer" --tasks owner/repo:renew-the-token.md
devkit release-history note --withdraw <note> --why "It was another release"
```

- A release may have several notes: the cause once it is known, the action when it is decided. `who` is the agent
  or the person that runs the command, or `--who`.
- `devkit release-history` marks a failed release with `(no note)` and counts them; `show <id>` prints the notes.
- A release that did not fail is refused with `release-not-failed`, and one this machine does not know with
  `release-not-in-history`.
- A note that was taken back stays with who took it back and why. A list does not have it, and a reader that
  follows the changes is told to drop it.

A note is `{ id, release, cause, action, tasks, who, at, withdrawn }`, where `release` is the `id` of the release.
It is a change of the history like a release is: one `mark` stands for both, a note is told at once by
[the signal of the node](release-observation.md#a-release-that-arrives-without-asking), and with `after` a page may
hold notes alone, so it is read again until the mark it gives is the one it was asked with. `limit` counts both.

The notes another keeper has are taken in by their `id`, one JSON object to a line, also when the release itself is
not here. All lines are judged before the first is written, and the same file taken in again adds nothing:

```bash
devkit release-history accept notes.ndjson --notes --from "the old keeper" --dry-run
devkit release-history accept notes.ndjson --notes --from "the old keeper"
```

A program calls `acceptReleaseFailureNotes` of `stitchdevkit/release/run-observation`.

## What waits for a release

```bash
devkit release-history upcoming                  # every project of this machine
devkit release-history upcoming --project shop
```

It reads the checkouts of the machine (`devkit projects`, which looks in the folder of `/etc/stitch/projects`, else
where the packages of the machine were published from) and tells of each project that has something nobody has
released:

| Field | What it says |
|---|---|
| `project`, `productName`, `repository`, `directory` | whose changes they are |
| `parts` | what comes out together: the `units` of `releaseUnits` with one changelog and one tag; one part without units for a project that declares none |
| `parts[].released` | the last release: the newest tag of the units on the way to `HEAD`, else the last verified deployment the history has, production first |
| `parts[].sections` | what the changelog says now and did not say in that release: new versions and `Unreleased`, uncommitted words too |
| `parts[].commitCount`, `commits` | the commits since then that touch what ships (`shippingPaths`) |
| `closedTasks` | the tasks closed since then, in every checkout of the project |
| `problem` | what could not be read; the rest of the answer stands |

A project with neither a tag nor a deployment is left out: there is nothing to count from. The answer
is `{ releases, problem }`: `problem` says why the projects of the machine are not known, and an empty list then says
nothing. The command exits with 1 for it.

Over the wire it is `readReleaseHistoryPage(client, { upcoming: true, limit: 1 })`, in the field `upcoming` of the
page. The text of the changelog (`notes`) and the `commits` come only with `project` and `texts: true`. It is
read from the checkouts at each question, so no signal and no `mark` speaks of it.

## Who uses a package

`packages` of `node-release-history-read` answers which version of a package each project of the machine asks for and
which one it has. It takes up to 32 names, and `project` narrows it to one project.

```json
{
  "packages": {
    "uses": [
      {
        "project": "shop",
        "repository": "example/shop",
        "directory": "/srv/shop/apps/site",
        "package": "kit",
        "declared": "^1.2.0",
        "installed": "1.4.0"
      }
    ],
    "problem": null
  }
}
```

- There is one entry for each manifest that names the package: the root, each workspace and each package that is
  installed apart. `declared` is what stands there, a range, `catalog:` or a file as well.
- `installed` is what that directory gets, looked for as a module is looked for. `null` says that nothing is installed.
- `problem` names the manifests that could not be read, and says why when the projects of the machine are not known.
  A package missing from the list is known to be unused only when it is `null`.

## How it is kept

The resident service of the node reads the journal of each deployment and the journal of publications, each
from the last record it took in. It does not read the index the node prunes, so a pruned index costs the
history nothing. The first reading takes everything the journals still hold.

- Records are read twice without harm: the same events give the same record.
- A field that this version cannot read costs the record that field and nothing else.
- Before the data of a retired deployment is removed, its journal is read to the end. If the history cannot
  be written at that moment, the data stays.
- A history that cannot be written stops nothing else: the service log says `release-history-not-followed`.

It lies in `/var/lib/stitchdevkit/release-history/releases.sqlite` on Linux, and beside the journals on macOS.
An update of DevKit does not touch the file. A later version adds to its tables and never takes away.

## Copies of the releases of other machines

A history goes with its machine: a server that is given back takes what was released there with it. A machine
that stays keeps copies. `devkit release-history` lists them with its own releases, and a program asks for them
with `copies: true` or `allNodes: true`. `node` names the machine a release was made
on, and `copy` says that this is a copy. The record of that machine is the main one for as long as it answers.

### Taken from a machine

```bash
devkit settings take-releases-from node-1 release.node-1.lifecycle --why "its owner may give it back"
devkit release-history take
```

The setting `take-releases-from` names the machines by their StitchWire name, each with the topic it announces
its releases on. The service of the node subscribes to the topic. It reads the history of that machine when the
subscription stands, at each signal and when the wire says that signals were lost, always from the mark of the
last reading, the first time from the beginning. Nothing is asked by the clock. A change of the setting is taken up at once: the service watches its file.

- Every release made there is taken, wherever it was launched from, with its texts. What that machine itself
  keeps of others is passed over.
- `devkit release-history take [<node>...]` reads now, and says of each machine how many of its releases are
  kept here. It ends with 1 when one of them did not answer.
- When a machine does not answer, its finished releases stay as they are, and one that was running is `unknown`
  until it answers again. The service log says `release-history-not-taken` with the reason, once for each reason.
- A release this version cannot read is asked for again at each reading, and `take` counts it.
- This machine needs the right to read `node-release-history-read` there and to subscribe to the topic
  ([host-apps-operator.md](host-apps-operator.md)).

### Launched onto another machine

`devkit deploy` and `devkit deploy --rollback` run on one machine and release onto another. The machine that is
released onto keeps the main record. The one that launched keeps a copy under the same `id`, from the first
moment of the release, whether it takes the others of that machine or not.

- While the release runs, the copy follows its stages. When it ends, the machine it was made on is asked for its
  record with `apps deployment-release`, and what that says replaces what the copy said. The copy fills in only
  what the main record left unsaid, such as `cwd`.
- A release that was refused before it reached the other machine is in the copy with its reason.
- When the link breaks, the outcome of the copy is `unknown`, `lostAt` says since when, and there is no
  `finishedAt`. It is never taken for a success or for a failure.
- The other machine is asked again until it answers: every minute at first, then ever more seldom, once a day at
  most, for 30 days. The periodic pass of the node does it, and `devkit release-history settle` does it at once.
- A release that never reached its machine is closed as `abandoned` when that machine answers that it knows
  nothing of it and the process that launched it is gone.
- A machine whose DevKit does not know `apps deployment-release` yet does not answer. A release that was followed
  to its end keeps the outcome that was seen, and its record is asked for until the machine is updated.
- A release made on the machine itself, or launched there by a hosted run, has no copy anywhere else.

A reader of several machines meets both records. They are one release: `id` and `identity` are equal, and the
one without `copy` is right where they differ. `--all-nodes` on one machine shows a release once.

A history that cannot take the copy stops no release; the command says so in one line.

## Handing releases over

A keeper of older releases writes one JSON object to a line, and the machine takes them in:

```bash
devkit release-history accept releases.ndjson --from "the old keeper" --dry-run
devkit release-history accept releases.ndjson --from "the old keeper"
```

An object is a record as in the table above, with `nodeId` in place of `node` and `transferred`. Every field is
named, and one that nobody knows is `null` or an empty list. The schema is `TransferredReleaseSchema` of
`stitchdevkit/release/run-observation`.

```json
{"id":"0b79d089-178c-46dd-b310-a8241ac19bed","kind":"deployment","identity":{"schemaVersion":1,"projectId":"shop","deploymentId":"shop-web","environment":"production"},"version":"1.4.0","tag":null,"sha":"84d673abf322912622b9414919bc4fa6239dee63","previousSha":null,"command":"deploy","attemptNumber":1,"outcome":"failed","stage":"verify","reason":"the page answered 502","actor":{"kind":"human","name":"Release Owner"},"startedAt":"2026-08-22T09:00:00.000Z","updatedAt":"2026-08-22T09:03:00.000Z","finishedAt":"2026-08-22T09:03:00.000Z","durationMs":180000,"stages":[],"availability":{"status":"measured","interruptionMs":4000},"timing":{"scope":null,"gateMs":90000,"buildMs":null,"publishMs":null,"deployMs":60000,"totalMs":180000},"migrations":{"status":"applied","count":1,"names":["20260822_orders"],"reason":null},"recovery":{"state":"rolled-back","reasons":[]},"commitSubject":"feat: open orders faster","purpose":null,"contents":[],"workItems":[],"nodeId":"node-1"}
```

- All lines are judged before the first is written. One that is not a release is refused by its number.
- A record handed over again adds nothing. One that says something else now replaces the one handed over
  before. The answer counts the new, the changed and the known.
- What the machine recorded itself stands. A handover fills in only what the record left unsaid, such as the
  reason of a failure or who started the release.
- A handed-over release becomes the machine's own once its journal tells of the same release.

## Releases of several machines

A machine keeps its own releases, and each release is handed over to the machine it was made on. That is the
machine named by `nodeId`; its earlier names count too.

A machine that is gone has nobody to hand its releases to. They are taken in by any machine that stays, under
the name of the one that is gone. They are not mixed with the releases of the keeper: `--node <name>` asks for
them, and `--all-nodes` for everything.
