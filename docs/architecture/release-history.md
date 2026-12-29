---
title: Release history
description: Every release a machine made, kept without a term in one short record, and how other keepers hand theirs over.
type: architecture
status: active
created: 2026-12-26 18:19 +00:00
updated: 2026-12-28 12:24 +04:00
---

# Release history

A machine keeps one short record of each release it made, for as long as the machine exists. Deployments and
publications are both in it, the failed ones too. What takes room (the events of a release, its evidence,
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
| `--outcome <name,name>` | `verified`, `failed`, `rejected`, `abandoned`, `superseded`, `rehearsed`, `no-op`, `running`, `not-launched` |
| `--version <v>` | the releases of one version |
| `--since`, `--until` | the time they started: from this instant, and before that one |
| `--node <name>`, `--all-nodes` | the releases of another machine that were handed over to this one |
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
`until`, `node`, `allNodes`, `limit`, `cursor` and `after`, and two more:

- `id` asks for one release by its number, whichever machine made it.
- `texts: true` puts `purpose`, `contents` and `workItems` into each release, which makes it the whole record.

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
| `availability` | how long the service did not answer: `status`, and `interruptionMs` as an upper bound |
| `timing` | `gateMs`, `buildMs`, `publishMs`, `deployMs` and `totalMs`; `scope` says whether the total is of the pipeline or of the deployment alone |
| `migrations` | `status`, `count` and `names` of what the database was given; `reason` when they were not counted |
| `recovery` | what was done after a failure, such as `rolled-back` or `manual-required`, and the `reasons` |
| `commitSubject` | the first line of the commit, in a record whose keeper knew it |
| `cwd` | checkout root the release was conducted from, when recorded |
| `repository` | `owner/repo` repository slug the release belongs to, when recorded or verified from release evidence |
| `releaseUrl` | confirmed HTTPS URL of the release page (such as a GitHub Release), when recorded or verified for a GitHub publication |
| `purpose`, `contents`, `workItems` | what it was for, the changelog of each unit and the tasks |
| `node`, `transferred` | another machine's name, and who handed the record over |

`reason` is `null` for a failed release whose journal never said why; the stage it stopped at is still there.
What nobody measured is `null`. The journals of DevKit do not hold the first line of a commit, so
`commitSubject` is filled in by a handover only; what went into a release is said by `contents`.

A list carries `summary` in place of the three text fields.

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
