---
title: The release card and its journal
description: A release's terminal transition as typed data without a channel, thin formatters and an atomic incident journal; delivery belongs to the application.
type: architecture
status: active
created: 2026-11-13 14:44 +07:00
updated: 2026-11-24 23:16 +08:00
---

## Three layers

| Layer | Entry | What it is |
|---|---|---|
| Facts | `stitchdevkit/release-transition` | `release-transition/v4`: what the release did |
| Card | `stitchdevkit/release-transition` | What to tell the reader: English lines with roles, without markup and without a channel (`describeReleaseTransition`, formatters) |
| Journal | `stitchdevkit/release-transition` | What must survive a restart: the release incident and the chosen card of each transition (`createReleaseCardJournal`, `ReleaseCardJournalStateSchema`) |

Each layer is used on its own. A project that needs only the fact reads the transition.
A project with its own text takes the card and edits it, or builds its own presentation from the card's
`kind` and `transition`. A project without requirements of its own takes the card, a formatter and the journal.

There is no channel in the core. Delivery — the inbox directory, the queue, retries, the sender, the bot token, the chat —
is chosen and kept by the application. Both entries import only Zod: neither an application framework, nor
storage, nor the release engine is in their graph, and the card is also built for the browser.

## Card

```ts
import {
  describeReleaseTransition,
  formatReleaseCardPlainText,
  formatReleaseCardTelegramHtml,
} from 'stitchdevkit/release-transition';

const card = describeReleaseTransition(transition, presentation, incident);
```

`describeReleaseTransition` is a pure and total function: it reads no clock, files,
process state or credentials and returns a card for any transition.

```ts
{
  kind: 'released' | 'rolled-back' | 'recovered' | 'failed' | 'rejected' | 'no-op',
  tone: 'success' | 'failure' | 'neutral',
  worthAnnouncing: boolean,
  icon, title,
  lines: [{ kind, icon, label, text, strong, componentId? }],
  transition,
}
```

- **A line is plain text with a role.** A line's `kind` is one of `project`, `environment`, `rollback`,
  `impact`, `product`, `component`, `stage`, `rolled-back`, `summary`, `availability`, `time`.
  A formatter writes the `icon`, then `label:` if there is one, then the `text`; `strong` marks the line
  the reader looks for first. A formatter does not need to know the roles, so a new line role
  changes no channel.
- **Silence is a field, not a missing card.** `worthAnnouncing` is false for `no-op` and for a
  verified release that switched no declared component. A rollback and the closing of an
  incident are always news. A project that reports everything does not read the field.
- **Facts beside the words.** `transition` is the whole original transition. A title of one's own by
  `impact`, by the switched components, or an entire presentation of one's own is written from it
  in ordinary code; the shared logic is not copied for that.

`presentation` declares the public names of the project and the environment, the IANA time zone
and the components a reader knows. The card speaks English, and there is no language to choose:
`words` replaces single phrases, or all of them for a project that speaks another language, and
`dateLocale` then names how that language writes a date (`en-GB` when it names none). The phrases
are data: the only placeholder is `{ms}` in the two measurement phrases. `ReleaseCardPresentationSchema`
rejects an unknown time zone, a repeated component `id` and an unknown phrase where the
presentation is declared.

### What the card says

- `released`, `rolled-back` and `recovered` show the confirmed facts and the versions of the declared
  components. `recovered` is a verified transition of another invocation, later than the open
  incident.
- `failed` and `rejected` name the stage and the known state of service. The stage is shown
  only as the engine's identifier; the free text of a refusal does not reach the card.
  `switched: null` and `impact: unknown` stay unknown and do not turn into "no changes".
  The `rolled-back` stage of a release that did not happen gives a separate line about the rollback.
- A public summary that is `available` is included as it is, `none` is omitted on purpose, `unavailable` gets
  a separate line without a reason.
- `measured` with zero means "no interruption was observed". A positive `interruptionMs` is an upper
  bound on the measured grid and is said as "at most"; the grid step is shown when it is known.
  `not-measured`, `incomplete`, `unavailable` and `observer-failed` are told apart; the internal reasons
  of probes are not published.

### Formatters

`formatReleaseCardTelegramHtml(card, { maxLength })` returns `{ text, parseMode: 'HTML' }` and
escapes every value; the default limit is 4096 characters. `formatReleaseCardPlainText(card)`
returns the same text without markup: mail, a log, a channel with its own formatting. A card that
does not fit first loses the end of the summary, then the last lines of the body; the release time stays.

A formatter for another channel is a few lines over `card.lines`: a heading from `icon` and `title`,
a line from `icon`, `label` and `text`.

## Journal

```ts
import {
  createReleaseCardJournal,
  ReleaseCardJournalStateSchema,
} from 'stitchdevkit/release-transition';

const journal = createReleaseCardJournal({ store, scope, presentation });
const { key, card, replayed } = await journal.accept(transition);
```

`store` is given by its shape — `read()` and `update(transition)`, where `update` owns the
read-modify-write critical section. The application passes the atomic store it already uses,
together with the schema `ReleaseCardJournalStateSchema`. `scope` is the placement
`projectId × deploymentId × environment`; one store does not serve two placements.

`accept` is idempotent. The first call for an invocation/outcome chooses the card by the incident
open at that moment and pins it; every later call returns the same card and the same
`key`. So the card that closes an incident stays that card after the incident is closed.
The same invocation/outcome with different facts is rejected.

A release incident is opened by a `failed` or `rejected` transition and closed by a later
`verified` of another invocation. A PID and an ordinary process start take no part in it. The order is the
order of events, not of arrival: a transition older than the last one counted neither opens nor closes
an incident, an equal timestamp does not prove order, and `no-op` does not move time.

`retain` (1000 by default) is the number of cards kept; it covers the redelivery window
of whatever brings the transitions.

## Delivery

The release declaration includes the recording of transitions:

```ts
const managedApplicationRelease = defineManagedApplicationRelease({
  application,
  project,
  releaseTransition: {
    stateDirectory: 'runtime/release-transitions',
    publicSummary: 'commit-subject',
  },
});
```

`stateDirectory` is a relative path under the placement's persistent state root.
`releaseDeployConfigOf` and the ordinary `runReleaseProjectCommand` keep the declaration; it passes
the same check as the low-level `ReleaseDeployConfig`. Without the declaration the application gets no
transitions.

The release puts one file `<invocationId>.json` into this directory per transition. The application reads it with its own
inbox mechanism and calls the journal in the handler:

```ts
const journal = createReleaseCardJournal({
  store: fileStateStore(path.join(directory, '.release-card-journal.json'), {
    schema: ReleaseCardJournalStateSchema,
  }),
  scope: { projectId: 'example-worker', deploymentId: 'primary', environment: 'production' },
  presentation: {
    project: 'Example worker', environment: 'production',
    timeZone: 'Asia/Novosibirsk', components: [{ id: 'example-worker', label: 'Worker' }],
  },
});

directoryInbox({
  directory,
  schema: ReleaseTransitionSchema,
  handle: async ({ entry }) => {
    const { key, card } = await journal.accept(entry);
    if (card.worthAnnouncing) await send(formatReleaseCardTelegramHtml(card), { key });
  },
});
```

The guarantee is at-least-once. A handler whose `send` threw is retried by the inbox
mechanism and gets the same card and the same `key`; a channel refusal does not lose the card. A crash
between a successful send and the inbox mark gives a repeat, which a deduplicating channel suppresses by
`key`. The notification resource must not be required for the application's readiness: its work does not
depend on the availability of the operator's channel.

## Checks

`release-transition-card.test.ts` covers the card and both formatters across all states;
`a-project-keeps-its-own-release-card.test.ts` covers a title of one's own, lines of one's own, a channel of one's own and a
presentation of one's own in ordinary code; `release-transition-journal.test.ts` covers idempotence, the incident,
the order, refusals and the full path through a real inbox and the application's file store with
a refusing channel; `a-transition-reader-imports-only-zod.test.ts` covers the import graph and the browser bundle.
