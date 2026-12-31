---
title: Release observation
description: Stable identity, durable journal, lifecycle events, verified verdicts and external availability evidence.
type: architecture
status: active
created: 2026-08-22
updated: 2026-12-30 18:15 +04:00
---

# Release observation

## Replacing an unpublished candidate

`publication-candidate supersede --observer <id> --expected-run <old-uuid>
--expected-sha <old-sha> --run <new-uuid> --sha <new-sha> --version <version>
--tag <tag> --reason <reason>` explicitly replaces a candidate of the same identity/version/tag/policy.
The operation and reconcile use one transition lock. A new invocation and SHA are required;
a repeat of an unchanged request returns `already-superseded`, a change of the expected identity refuses.

The owner re-reads a fresh provider snapshot. The absence of a release page is not enough on its own:
a confirmed absence of the tag and of a publisher run is needed. Even a queued workflow with a runId means
a publication has started and forbids the replacement; unknown, stale and a provider failure also refuse.
The operation does not cancel CI/workflow, does not delete the tag and does not change the registry. The
local lock is not a GitHub lock: the sender must stop a parallel release of the old candidate.

The old run gets a separate terminal state `superseded`, neither failed nor verified. Coordination
keeps the CI evidence and `supersededBy` (both invocations/SHAs, the reason, the time); the new checkpoint
carries `supersedes`. A durable pending supersession is recovered by the same request; an ordinary declare
cannot bypass an unfinished replacement. Readers on the same `schemaVersion` ignore unknown
additive fields written by newer releases (while emitters enforce strict write schemas); readers
older than `superseded` support still require the updated `state` enum before reading superseded
terminal records. The implementation is the internal module
`publication-candidate-supersede` (`supersedePublicationCandidate`,
`PublicationCandidateSupersedeRequestSchema`, `PublicationCandidateSupersedeOutcomeSchema`).

Observation is an evidence-only projection of the release engine. Attempts and lifecycle receipts
remain authoritative; journal, events and availability never participate in planning, migration,
activation, rollback or the release verdict.

## Identity

### Confirmed identity renames

`node-targets-read` on `stitchdevkit.node-observation` (revision `4`) accepts an optional
`lineage: {after: null, limit: 100}`. The transport and read grants do not change. In the SDK
`nodeReadRequest({operation: 'node-targets-read', lineage: {after: null, limit: 100}})`
goes through the ordinary read-only client; the page schema `NodeIdentityLineagePageSchema` and its type `NodeIdentityLineagePage` are available from the root of `stitchdevkit/release`.
A request without `lineage` keeps the answer as it was and reads no receipts. An owner surface ≥ 0.170.0
is required; a missing field on an old owner is the absence of the capability, not the absence of renames.

`node-targets-read` returns every deployment owned or actively observed by the node in `deployments`:
activated deployments from `catalog.json` (with their declared `targets`, `releaseSha`, and `repositoryId`),
declared or issued pre-activation entries from `deployment-roots.json` (excluding cleanly retired
deployments without a newly accepted observation checkpoint), and accepted observation checkpoints
(`accepted: true`) before their first `activate`. Pre-activation deployments report `targets: []`,
omit `releaseSha`, and carry `repositoryId` when a declared `release-content/v1` record exists in
the node observation index. This guarantees that the owner never emits lifecycle events for an
identity absent from its own `deployments` surface, including first deployments that fail during
`prepare`, `preflight`, `candidate`, or `migrate`.

An observation index that cannot be read does not take the catalog and the declared roots down with
it. The answer then carries `observation`, the `unavailable` shape of the node contract:

```json
{ "status": "unavailable", "reason": "observation-index-invalid", "detail": "the index is not JSON: …" }
```

It says that what only the index knows (pre-activation checkpoints, and the `repositoryId` it names for
a declared root) is missing from `deployments`, not absent from the node; a `lineage` asked for beside it
reads as `evidence-unavailable`. `reason` is `observation-index-forbidden` when the node may not open the
index (`EACCES`, `EPERM`), `observation-index-unreadable` for any other failure to read it (an I/O error,
a path that is not a regular file, an index over its byte bound), and `observation-index-invalid` when it
is read but is not JSON or does not match its schema. `detail` is for a person and is not parsed. The cause
goes to the service journal as `node-targets-observation-unavailable:`. Any other failure, which is a defect
in the reading code, fails the answer instead of being reported as an unavailable index. An answer without
`observation` read the index, or found none yet. `status` is a closed set; `reason` is open: the tolerant
reader (`readCompatibleResidentNodeResponse`) accepts a reason it does not know and keeps fields it does
not know, so a new reason or field does not change the schema version.

The additional answer field `lineage` has the schema `node-identity-lineage-page/v1`:

```json
{
  "schema": "node-identity-lineage-page/v1",
  "status": "ok",
  "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "catalogRevision": 12,
  "records": [{
    "receiptId": "10000000-0000-4000-8000-000000000001",
    "receiptDigest": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    "sourceIdentity": {"schemaVersion":1,"projectId":"old-app","deploymentId":"primary","environment":"production"},
    "targetIdentity": {"schemaVersion":1,"projectId":"new-app","deploymentId":"primary","environment":"production"},
    "currentIdentity": {"schemaVersion":1,"projectId":"new-app","deploymentId":"primary","environment":"production"},
    "committedAt": "2026-09-27T10:00:00.000Z",
    "catalogRevision": 12
  }],
  "complete": true,
  "nextCursor": null
}
```

The example is synthetic. The receipt ID and digest are immutable; currentIdentity is the catalog anchor of
the whole chain. The order is catalogRevision, then receipt ID. A page holds no more than 100 records
and 256 KiB; reading is bounded to 4096 receipt files of 64 KiB each. The cursor is bound to the digest of
the catalog revision and of the whole projection: `stale-cursor` requires re-reading with `after: null`,
not stitching different snapshots together. A restart does not change the revision by itself.

The catalog and committed receipts are read under the owner catalog lock, including the window of a
rollback cutover. A link is confirmed by the target identity, the runtime root, the repository ID of the
current deployment and the strictly decreasing revisions of previous transitions; the old root is taken
only from receipt history or digest-bound recovery. Names may repeat at different revisions. Foreign,
future and preview-only records give no link; an ambiguous chain gives `unavailable` with
`ambiguous-lineage`, unavailable/damaged evidence `evidence-unavailable`, exceeding the
bounds `limit-exceeded`. For an old receipt without history only its own transition is proven:
the preceding root is not guessed. `complete` means the end of the available confirmed
projection, not proof that no other history exists.

The consumer keeps receipt IDs and reads the remaining pages after a missed signal. The settings and the
conflict policy belong to the consumer: an explicit target setting takes priority. Reading
lineage does not rewrite signed events and is not a reason to announce releases again.

`project.id` is the canonical `projectId`. A project opts in with exactly one declaration:

```ts
observation: {
  enabled: true,
  deploymentId: 'primary',
  environment: 'production',
}
```

Absent declarations and `{ enabled: false }` normalize to `null` and create no events. The
serialized v1 identity is `{ schemaVersion, projectId, deploymentId, environment }`. Uniqueness
between multiple deployments belongs to the consumer/control-plane registry; DevKit validates one
declaration without inventing a fleet registry. `mirror.environment` is unrelated GitHub metadata.

### A release that publishes rather than deploys

The triplet presumes **a place where it is deployed**. A publication has no such place: its coordinates
are the registry and the package name, and `environment` for it is not "unknown" but not defined at all.
So the kind of release distinguishes the identity itself rather than hanging beside it as a flag:

```ts
{ schemaVersion: 1, kind: 'publication', projectId, registry, packageName }
```

`ReleaseRunIdentity` carries both forms and distinguishes them **by composition**, not by a discriminant:
every record already lying in the journal was written without one, and a historical identity must keep
meaning exactly what it meant. A publication identity carries no `deploymentId` and cannot be
taken for a deployment; `isDeploymentIdentity()` is the only place where this question is asked.

The reason this is not a subset of a deployment was measured on a real run of a library publication:
seven stages, and **none of them changes the running system**. There is no `migrate`, no `activate`, no
runtime root and no host. A failure before the registry accepted the package leaves no trace outside; a
failure after it is not rolled back at all, because a published version is not withdrawn but replaced by
the next one. This is the opposite of a deployment in reversibility, not a part of it.

**The stages are declared by the run, not by a vocabulary.** At one consumer a publication is `gate · commit · push ·
certify · tag · publish · attest`; at DevKit itself `candidate · ci · gates · evidence · commit · tag ·
push · assemble · github-release · npm · verify · publish-release · node-update · status`, fourteen
stages of which three share a name with the other list. Any closed enum that fits one lies about the other; a page
that draws the list the run declared is strictly better informed than a page that draws a list
it assumed.

**The run says why it failed and what it was released for.** A transition carries `detail` (up to 512
characters, `PUBLICATION_STAGE_DETAIL_MAX`) — the publisher's words about the stage; the reader folds it
into `stages[].detail`. `conductPublication` puts `publicationFailureDetail(message)` into a failed
transition; in DevKit's own release (`bun run release`) the message is the stage's command and its exit
code, and the cause is the stage's own output. A transition may also carry `releaseIntent` — a
declaration of the same shape as an application release's `release-intent`: the goal and the work
items the run was released for (`declared` with the list, `none` with an empty list, `not-provided`).
DevKit's own release declares none.
The write-side emitter (`publicationEvent`) validates transitions strictly so producers cannot emit
typos or stray keys, while read-side journal and page schemas (`ReleasePublicationEventSchema`,
`PublicationRunsPageSchema`, `PublicationRunSearchSchema`) strip unknown additive keys within the
same `schemaVersion` so older readers keep reading journals written by newer DevKit releases.
Readers older than 0.205.0 still used a strict read schema and skipped transitions with those fields.

`publication-observe` is the write entry point: one transition per call, so that a run in flight is seen as
a run in flight; the position is taken from the declared list (a counter kept by the caller first lies at
the first skipped stage), and `eventId` is a digest of the run, the stage and the state, so a repeated
call appends nothing.

Reading is done by **another** command — `publication-runs-read`, and the separation here is not tidiness.
A remote reader is authorized per command, so a reader hidden behind a `--read` switch of the writer is
authorized only together with the right to write — that is, never authorized, and a run nobody can see
equals a run that was never recorded. One name — one effect; that is exactly what the command registry
exists for.

`readPublicationRuns({ root, cursor, limit, maxBytes, strict: true })` and `publication-runs-read [--max-bytes N]`
use one reader and answer `publication-runs/v2` (`publication-run-search/v2` for searches) by
default; `--schema v2` remains accepted, while `--schema v1` is refused naming 0.291.0. The opaque
`nextCursor` (`PublicationCursorSchema`, covering `v1` journal cursors and digest-anchored `v2`
checkpoints) binds the position of the last record, including a record of another event type, to a
digest of its complete source JSON. A poll that confirms this record and finds no newer one returns
the same empty page before loading the publication fold. When `maxBytes` is supplied, page packing
measures serialized UTF-8 payload size in O(N) time and stops before crossing the cap; if even the
first run exceeds `maxBytes`, the reader returns `status: 'oversized'` with `maxBytes`,
`observedBytes`, and the cursor of the oversized boundary instead of truncating JSON.

Start with `null` (omit `--cursor` in the CLI). Apply the page and save `nextCursor` together, then
continue with that value. The stage `eventId` is the replay key. `transitionOrdinal` is the
publisher's ordinal, which two transitions of one stage can share. For global order, flatten the
stage lists and sort by `ownerCursor`, the fixed-width position in this journal. Treat positions
as order within one journal history. A replay after restoration can assign a different position
to an already imported event.

`expired-cursor` means current retention removed the record needed to confirm the position.
`cursor-reset` means the position was unverified, ahead of the journal, missing or changed, or
the journal changed while reading. When its reason is `journal-changed`, retry the same cursor.
For other reasons and for `expired-cursor`, preserve imported records and replay from `null`,
using `eventId` to avoid duplicates. `firstAvailableCursor` identifies the first retained record for
diagnostics. Resuming after it would skip that record. A restored copy with the same confirmed
record still accepts the opaque cursor. A genuinely empty journal read from `null` returns a
complete empty page. Use strict reads for imports so a malformed transition stops the checkpoint.

#### A release made in parts

A release may be built now, published later and installed later still. It stays one record. The project gives `conductPublication` the
whole plan, names the stage that publishes, and names the part it wants to run:

```ts
await conductPublication({
  publication: { ...release, stages: ['tag', 'build', 'publish', 'install'], publishStage: 'publish' },
  stages,
  until: 'build', // the next start says `from: 'publish'`
  journal: commandPublicationJournal(),
  report: console.error,
});
```

| Start | Record | `state` of the outcome |
|---|---|---|
| ends before the last stage of the plan (`until`) | stays open and names the stage it goes on with in `pausedBefore` | `paused` |
| `from` the stage where an earlier part stopped, same package, version, commit and plan | goes on in that record, whose `id` the outcome gives | `verified` after the last stage |
| `from` any other stage, as after a failure | a record of its own, planned from that stage on | `verified` after the last stage |

A failed record is never gone on in: a second try is a second record, so tries can be counted.

`publishedAt` is when the stage named by `publishStage` ended. Every later transition carries it, and so does a later record of the same version
and commit. A reader that tells people about releases uses it so:

- the version is out: `publishedAt` is set for the first time, whatever `outcome` says;
- the release is complete: `verified`;
- the version is out and did not reach a machine: `failed` with `publishedAt` set;
- nothing went wrong: `paused` of `readNodePublications`, and `running` with `pausedBefore` elsewhere. Name the failed states, `failed` and `aborted`,
  instead of taking every other one for a failure.

It is `null` in the records of a DevKit before 0.338.0 and of a script that calls `publication-observe` itself. `releaseUrl` is recorded
from the same moment, because before it the address leads nowhere.

The conductor tells both to `publication-observe` in `DEVKIT_PUBLICATION_PROGRESS`. A command older than the conductor does not read it:
the parts are still one record, without `publishedAt` and `pausedBefore`.

#### Publications in flight

`readNodePublications()` from `stitchdevkit/release/run-observation` answers what a list of sessions asks: which
publications this machine conducts now, and which ended within the last ten minutes. It opens the newest records of the
journal alone (one day back, at most 2 000), so a new process answers in tens of milliseconds where folding a ledger of
fourteen thousand records takes seconds. A process that asks every few seconds opens each record once and again only when
its file is another one, which takes it about three milliseconds of a processor. It never replaces `readPublicationRuns`, which reads the whole ledger.

```ts
import { readNodePublications } from 'stitchdevkit/release/run-observation';

const snapshot = await readNodePublications();
if (snapshot.status === 'ok')
  for (const run of snapshot.publications)
    if (run.actor?.kind === 'agent')
      console.log(run.actor.address, run.stage, `${run.completedStages + 1}/${run.plannedStages.length}`);
```

| Field | Meaning |
|---|---|
| `state` | `running`, `verified`, `failed`, `paused` between two parts of a release, or `aborted`: the publisher is gone and never said how the run ended |
| `publishedAt` | when the version came out; `null` while it has not, and when the publisher does not say |
| `cwd` | checkout root the publication was conducted from (`--cwd` / `ConductedPublication.repositoryRoot` / `process.cwd()`), or `null` when unrecorded |
| `stage`, `completedStages`, `plannedStages` | the stage the run is in or stopped at, how many are behind, the declared plan |
| `stages` | every planned stage: `name`, `number`, `status`, `startedAt`, `finishedAt`, `durationMs` |
| `startedAt` | `null` when the first record on file is not of the first stage |
| `finishedAt` | `null` for `running` and `paused`, and for `aborted`: nobody recorded when it died |
| `expectedFinishAt` | now plus what the stages ahead took in the last verified publication of the package; `null` without one |
| `mirrors` | the same release (project, package, version and commit) as an observer of another registry reports it |
| `publisher` | what is known of the conducting process, below |

The `status` of a stage is `pending`, `running`, `passed`, `failed` or `unrecorded`: the run went past it and the journal holds
nothing of it, because it was passed over or its record was lost. A stage whose end nobody wrote ended when the next recorded one
began. The stage an `aborted` run died in stays `running`, as the step of an aborted run does.

The conductor names its process to `publication-observe` in `DEVKIT_PUBLICATION_PUBLISHER`, and the transition keeps it as
`payload.publisher`. An environment variable, because the installed command may be older than the conductor and would refuse
an option it does not know.

| `publisher` | A run without a terminal transition is |
|---|---|
| `alive` | `running`, however long it is silent |
| `gone` | `aborted`, for ten minutes after its last transition |
| `unrecorded` (an older conductor, or a script that calls `publication-observe` itself), `unverifiable` | `running` until another run of the package begins, which makes it `aborted`, or until two hours of silence, after which it is not told |

A run closed as `superseded` is not told. A machine that never published answers `ok` with an empty list; a journal that
cannot be read answers `unavailable` with `journal-unreadable` or `record-invalid`.

All node commands are one multicall binary compiled to bytecode (`node/commands/multicall-compile.ts`, with the native addon of its system inside), and each reads only the code
it needs. Measured on 2026-09-29 on a dev node: an empty read cost 0.35 s of CPU, now
0.02 s.

The write is made locally and names an authority that is not local. The package is published by CI, and
the right to say "published" belongs to it — but **a public repository cannot carry the name of a
private tool** in its sources, in the workflow or in the documentation. So the workflow does not write to
this journal and does not learn that it exists; the event is written by a local step that waited for CI,
and carries the CI run as evidence.

A run's duration is a sum of what was measured, or nothing. A partial sum presented as a total looks like
an answer and is one only by accident.

DevKit's own release writes every transition into the same journal as it happens, through
`conductPublication` (`stitchdevkit/release/publication`), the conductor a consumer's publication
uses: the tool cannot ask consumers to publish their runs where it does not publish its own. A
transition the journal refuses is counted (`journalFailures`) and said, and does not stop the release.

An import of recorded history meets records made under a previous publication identity, a previous
payload format, or twice within milliseconds. So a transition
the journal already holds under the same event id is recognized by the facts of the transition — run,
commit, moment, version, tag, stage, state, place in the plan — and stays as written; observations of one
transition are grouped by event id, and a new one is written by the first. A record with other facts is
`Observation source evidence collision`, and the run stops. History is not rewritten.

### Declared publication candidate

Automatic observation starts not with a search for the word `release` in a commit subject, but with an
explicit `publication-candidate/v1`. The declaration binds the version, the tag, the exact 40-character
SHA, the invocation UUID, the publication identity and the root-owned `publication-observer-policy/v1`.
The policy lies only in `/etc/stitchdevkit/publication-observers.json`; the CLI selects a declared observer
id and does not accept a caller-selected config path, credential, executable or shell fragment.

```bash
publication-candidate declare \
  --observer package-stable \
  --version 1.2.3 \
  --tag v1.2.3 \
  --sha 0123456789abcdef0123456789abcdef01234567 \
  --run 123e4567-e89b-42d3-a456-426614174000
publication-candidate reconcile --observer package-stable
publication-runs-read --limit 20
```

`declare` and `reconcile` serialize the full `read → decide → append → replace` transition with one
per-observer kernel lock. So a reconciliation that started on the previous terminal checkpoint
completes before a new declaration and cannot restore an old intent on top of it; the death of the
process releases the lock through the kernel. `declare` atomically saves the checkpoint and first appends
`intent/running` to the existing publication journal. Ordinary CI without a declaration does not get there.
For an observer with `publicationAuthority: provider-registry` the registry itself decides what is
published. So `reconcile` after a closed candidate declares the next published stable release of the
registry: the highest by version above the last tracked one, and with an empty history the newest.
The run id is derived from the tag and its commit. So a release nobody announced still gets into
the journal, and skipped versions are recorded one by one and in order.
`reconcile` is a bounded one-shot
that is convenient to call from a timer: it restores the checkpoint after a restart, honours the declared
poll interval, stale budget and exponential backoff, and appends to the journal only a changed stable
transition key. No separate daemon and no second history are created.
Before the first declaration a scheduled `reconcile` returns a typed `idle`, so one timer can
be enabled in advance without a false failed unit. The policy is still chosen only from the root-owned
config; `idle` does not allow discovery of CI runs and creates no journal event.

A node does not declare a topic the broker rejected. The binding check proved only the existence of
the adapter's socket, so the manifest offered `episodic-topic` while every wakeup was rejected, and
releases were read by a single poll. Now the last delivery attempt is recorded, a refusal on the declared
topic gives `binding.status: 'topic-refused'` with the broker's words, and the manifest declares
`cursor-read` until the first delivery that passes. The measured occasion: at a renamed node the
publisher's sequence did not move for a day while three releases went out.

`publication-coordination/v1` keeps the CI run/attempt/jobs, a separate publication run, the registry
result and the observation health (`fresh | stale | unavailable | settled`). `queued`, `running`,
`succeeded`, `failed`, `cancelled` and `unknown` stay distinguishable. CI success without exact registry
evidence is not publication success; the tag is recursively resolved to the exact candidate commit.
Nullable URLs are legitimate: the absence of a link is not replaced by invented evidence.

When a multi-registry publication candidate is discovered (`candidate-discovery.ts`) or reconciled
(`candidate-observer.ts`) without its own `releaseContent`, `releaseIntent`, `actor`, or
`attemptNumber`, `findSiblingReleaseMetadata` (`publication/sibling-metadata.ts`) scans up to 5,000
newest `release.publication/v1` records in batches of 24 across every run state (`running`,
`verified`, `failed`, `superseded`) for a sibling registry matching `(projectId, packageName, sha,
version)` with a different `registry` and fills only missing, strictly validated fields.
The observer first respects its declaration and the fields its own invocation has already
published. A retry in another registry may supply a new invocation but cannot replace the
intent of a continuing one. If the bounded journal no longer contains that run's opening event,
only its own recorded fields are reused. An unreadable journal leaves the declaration alone.
`enrichCoordinationMetadata` folds only the enriched fragment into the effective `transitionKey` via
`canonicalDigest` (leaving `intentDigest` unchanged) so crash-replayed coordination writes never
collide on `eventId`.

The provider snapshot sets the only current place of a run identity: primary, sibling or
superseded. Held `laterRuns` keeps only runs not represented in these places; a terminal sibling
replaces the previous running later run, keeping its job evidence. A new attempt archives the previous
one in `priorAttempts`, and an old attempt does not roll the state back. Conflicting classifications
in one provider snapshot are rejected. The other real runs are not deleted.

Terminal health is closed by one consistent observation in the checkpoint and the durable journal.
An explicit `refresh-settled` bypasses the next-poll schedule and refreshes the evidence without resuming
timer polling; an unchanged repeat adds no event. The read projection reports the same `settled` and
`nextPollAt: null`.

The authority sets the policy. The GitHub adapter applies only with `provider-registry`; an optional GitHub
mirror cannot certify `internal-origin`. So a provider outage worsens only the
health/freshness of observation, and does not rewrite the owner's release verdict.

One commit can carry several runs of one workflow — a release train starts one run per package
tag — and the question the evidence answers is "are all of them successful", not "is any of them
successful". The worst state decides, and the record names exactly the run that holds it;
with equal states the previous choice stays — the newest attempt. The measured occasion: a SHA had three
`release.yml` runs (two success, one failure), the record said `succeeded` and named a run that had nothing
to do with the failure, the candidate became `verified`, and the package whose publication failed had to
be fixed with a separate release.

`health.status` is written by a poll and refers to that poll, so a read answers the question of
freshness by its own clock: a record whose last poll is older than the declared budget reads as
`stale` — the previous refusal reason is kept, and its age is added to it. `settled` is not touched: the
candidate has a final answer and is not owed another poll. The measured occasion: a candidate lay for
more than a day in `running` with `health.status fresh` and `nextPollAt` in the past, because no poll
happened at all, and the status stayed as the last successful poll had written it.

A run's failure is final not at the moment it was seen, but when it can no longer be repeated.
GitHub reruns a failed or cancelled run as a new attempt of the same run id, so
a candidate with such a failure does not become `settled` until the policy's `rerunWindowMs` has passed
(by default 30 minutes, `0` — at once) since the failure's `eventAt`. Within the window the journal already
carries `failed`, the poll runs every `max(pollIntervalMs, staleAfterMs / 2)`, `health.detail` names the
moment of finality, and a new candidate is declared as usual. A rerun inside the window becomes the answer,
the failed attempt stays in `priorAttempts`; `skipped` gets no window — there is nothing to rerun. The
measured occasion: stitchkit 0.100.1 — publish attempt 1 failed at 12:28:05 UTC on a registry delay, the
observer closed at 12:28:20, and the successful attempt 2 at 12:33:21 did not get into the journal.

## Verifying the source of a node record

`node-release-observation-read` with `includeSourceEvidence: true` returns beside the event the full record
of the owner journal (`observation-source-evidence/v1`) and `acceptedProjectionDigest`. The record carries the journal envelope (`schemaVersion`, `cursor`), which the event does not have.
**A raw record must not be parsed with the event schema directly** — the envelope is stripped first
and the remaining event is parsed with the forward-compatible read contract (`projectObservationSourceRecord`:
drop the envelope, then `NodeReleaseSourceEventSchema`). The exporter, the restoration of saved
evidence (`captured`/`reconstructed`) and `verifyNodeSourceEvidence` all call this one function.

### Write-strict, read-forward-compatible schema boundary

Within a single `schemaVersion`, fleet nodes and external readers upgrade on different schedules: a
newer DevKit writer may add optional fields to journal events or observation pages before every
installed reader upgrades. DevKit therefore separates write validation from read parsing:

- **Producers stay strict (`z.strictObject`):** event emitters (`publicationEvent`,
  `projectVerifiedReleaseEvent`, `projectLifecycleEventFromAttempt`,
  `projectLifecycleEventFromOperatorOutcome`), actor parsers (`parseActorSpec`,
  `resolveActor`), release content builders (`readReleaseContent`), checkpoint/discovery
  writers (`candidate-storage.ts`, `candidate-observer.ts`, `candidate-supersede.ts`), and all
  authored declarations and read-request input schemas (`ReleaseUnitSchema`,
  `ReleaseContentDeclarationSchema`, `ProductReleaseDeclarationSchema`,
  `PublicationCandidateDeclarationSchema`, `PublicationObserverConfigSchema`, `*ReadInputSchema`,
  `ApplicationStopReadyInputSchema`) refuse unknown keys so producer typos fail immediately.
- **Read contracts stay forward-compatible (`z.object`):** publication and deployment observation
  read schemas (`PublicationRunsPageSchema`, `PublicationRunSearchSchema`,
  `ReleasePublicationEventSchema`, `NodeReleaseObservationPageSchema`,
  `NodeReleaseObservationEventSchema`, `ReleaseVerifiedEventV2/V3/V4Schema`,
  `ReleaseLifecycleEventSchema`, `ApplicationStopReadyEventSchema`, read results for receipts/logs,
  and nested read-only evidence objects) ignore and strip unknown additive keys on the same
  `schemaVersion`, while staying fail-closed on corrupt JSON, unsupported `eventType` or
  `schemaVersion`, invalid types on known fields, and identity mismatches.
- **Explicit strict boundaries remain strict:**
  1. `IndexStateSchema` and its container records (`release-state-schema.ts`), so
     `parseObservationIndexDocument` detects unknown index keys and emits the typed
     `state-newer-than-reader` notice;
  2. Cryptographically digest-sealed structures (`ReleaseIdentitySchema`,
     `ReleaseIntentDeclarationSchema`, `ReleaseWorkItemTransitionSchema`,
     `ActivationSetIdentitySchema` with `RuntimeGenerationSchema` and `ArtifactIdentitySchema`),
     whose canonical digest covers exact fields;
  3. Upstream `ProcessInstanceSchema` imported directly from browser-safe `stitchkit/primitives`.
- **`verifyNodeSourceEvidence` across versions:** `statableProjectionDigests` accepts the exact
  projection digest stated by a current, earlier (pre-default), or newer (additive-field) exporter
  derived from the digest-verified owner record, while refusing any tampering with the owner
  record, delivered event, or `acceptedProjectionDigest`.

`verifyNodeSourceEvidence(record)` (`stitchdevkit/release`) takes a page record and answers
`{ status: 'proved', sourceDigest, projectionDigest }` or `{ status: 'refused', field, reason }` with the first
field on which the proof did not hold: `sourceEvidence.source.digest` (the owner record was changed),
`sourceEvidence.acceptedProjectionDigest` (the named digest is not equal to the projection digest) or
`event.<path>` (the delivered event is not equal to the projection).

## Recovery reasons and node capabilities

The `release.lifecycle/v1` event carries in `payload` `recovery` (`not-needed`, `rolled-back`,
`manual-required`, `unavailable` or `null`) and `recoveryReasons` — a closed list of reasons for which the
release stopped at `manual-required` (`database-changes-block-rollback`, `rollback-incomplete`,
`activation-unfinished` and others). A reader to whom a reason is unknown gets `unrecognized`, not a refusal
of the answer; an event written before the fields appeared reads as `recovery: null`, `recoveryReasons: []`.
The version of the observation service (`stitchdevkit.node-observation`, revision 4) does not change: fields
and an operation were added, and raising the revision would refuse live readers.

The operation `node-execution-capability-read` (`node-execution-capability/v1`) answers what the node can do
as a host, before any project asks: the platform, whether a build resource policy is declared, the launch
tools, the boundaries of the `systemd` supervisor, the capability of a detached release and of
copying reusable outputs, the platform's weak guarantees. The project's own `ExecutionCapability`
(`explain`, `check`) depends on the project — supervisor, build mode and commands — so the node returns its
host half, and the reader joins it with the project's `explain`. The node plane names the operation in
`residentRead.operations`.

## Evidence of one form

The engine reads receipts, attempts, rehearsals, observation journal records and the node's observation
index only in their current forms: a record of a previous form is a schema refusal, not a read "as it
comes". The nodes were brought to one form by the one-off DevKit epoch 0.235.0; its code was removed in
0.242.0, when every declared node answered `current`.

What remains of the epoch on the nodes is the archive `state/runtime/archive/evidence-epoch-0.235.0/` —
records of previous forms. The engine neither reads nor writes it: the recovery of database maintenance
checks the sealed receipt only against live records, and the maintenance records of removed releases are
removed by cleanup together with their evidence.

Publication of receipts, attempts and rehearsals is serialized by the root's `archive/.evidence-epoch.lock`
lock. The path is the same that engines take starting with 0.235.0, so engines of different versions on one
root take one lock.
The lock order: deploy → evidence → journal; the writer holds the evidence lock only for the write.

## Durable journal

The engine owns `state/runtime/observation`. Each event is one atomically renamed record under
`entries/`; a process-safe append lock serializes cursor allocation. Cursors are opaque `v1-*`
tokens. `eventId` is the idempotency key: an exact repeat returns the retained record; a different complete source body under that ID refuses with a source evidence collision.

A reader of the tail (`observationJournalTail`, and the page read on it) lists `entries/` again only
when the directory moved (`settledDirectoryFingerprint`: its `dev:ino:mtime:ctime`); a directory
changed within the last second is listed on every read, because two changes inside one tick of the
file clock leave the same timestamp. Writers list it under their lock and never take a held list. On
a publishing machine the directory holds thirteen thousand names, and the resident's indexer and
snapshot listed, filtered and sorted them on every poll.

`readObservationJournal({ afterCursor, limit })` returns one of `ok`, `expired-cursor` or
`corrupt-record`. Empty `ok` is therefore never confused with retention or corruption. Compaction
records the highest discarded sequence before readers can report expiration. Transports may wake a
consumer, but replay always comes from this journal.

The runner exposes read-only operational commands:

- `observation-read [--after CURSOR] [--limit N]`
- `observation-receipt-read --cursor CURSOR --digest SHA256 --attempt UUID [--max-bytes N]`
- `observation-reconcile`
- `observation-compact RETAIN`
- `observation-append EVENT_JSON` for a trusted adapter projection
- `observation-operator-record --events-file FILE` for the operator's record of releases the node
  never saw (below)

## Events

`release.lifecycle/v1` keeps operator and production clocks separate. Production transitions are
derived from persisted attempt shapes and include `attemptId`. Deterministic transition identities
make repeated projection idempotent and keep overlapping same-SHA invocations separate.

An operator transition (`phase: operator`, `attemptId: null`) records a release the node never
saw: one refused before its launcher was invoked, whose progress stream ended with
`attempt.finished` and `outcome: refused-before-production` — a source gate, a gate workspace that
would not fit, an uncommitted release configuration, a plan the operator could not select, a
transfer that failed. Nothing else is recorded this way: a run whose launcher was invoked is told
by the node, by the engine or by the launcher's guardian, and a second record of it could disagree
with the first. `projectLifecycleEventFromOperatorOutcome` derives it from the operator's
`ReleaseCommandResult` and the stream's terminal event: `state` is the result's `failed` or
`rejected`, `occurredAt` the result's `finishedAt` by the operator's clock, `operatorStage` the last
orchestration stage the result names, `releaseContent` `source-not-captured`, and `processActivation`,
`recovery`, `logArtifact` and `liveLogReference` are null, because the operator knows none of them.
`payload.operatorOutcome` carries the terminal event itself (`ReleaseAttemptFinishedEventSchema`):
the outcome, the phase, stage and gate it stopped at, the refusal's code and first line, how the
release was named and `productionTouched: false`, which says that no process, serving link or
database was changed — not that nothing was staged on the node. A failed gate's output reference
is left out: it names a file on the operator's machine. The field is optional rather than
defaulted, so a production transition's body is the one it always was. The event id is
`lifecycleId({ phase: 'operator', invocationId, state })`: a delivery repeated is the same record,
and another outcome of the same invocation is refused as a collision.

The operator writes the record into the deployment's journal on the node by the rule every writer
outside the engine follows (`appendDeploymentJournalEvent`, shared with the launcher's guardian):
ask whether the node read the journal further than it reaches and write nothing if it did;
register the deployment's observation source; append. `--local` calls it on the machine it runs on;
`--direct` and `--dispatched` stage this checkout's runner beside a file of the records
(`release-operator-outcomes/v1`) in a private directory of the node, through `runServingRunner`
without the production lock, and run `observation-operator-record`, which answers per record
(`release-operator-outcome-record/v1`: `appended` or `replayed` with the cursor,
`journal-regressed` with the reseal command, `refused` for a record that is not an operator
outcome of this deployment). The runner is built in a directory of its own, not in the checkout's
artifact root, which a release refused at its gates may still be writing. `--actions` never
reaches the node and records nothing.

Every record waits first in the checkout, `<git-dir>/stitchdevkit/release-observation-pending/`,
written atomically before anything goes over the network and removed only when the node holds
it. A delivery is bounded by 30 seconds (`OPERATOR_OUTCOME_DELIVERY_BUDGET_MS`); a node that
cannot be reached, a node that serves no release yet, a journal that went back or the budget
spent leave the record queued, and the next `deploy` or `deploy --rollback` from the checkout
delivers what its deployment is owed before it starts, and again after it succeeds, so a refusal
before a deployment's first release reaches the journal with that release. Records keep the
`occurredAt` they were refused at; a reader orders by it, the cursor orders by arrival. The queue
holds fifty records; the oldest beyond that is dropped and named on the operator's terminal. The
result says how it went in `journalRecord` (`delivered` or `replayed` with the cursor, `failed`
with the reason, `not-declared` for a deployment without observation or a transport that never
reaches the node), and the operator reads the verdict before the delivery begins: telling the
journal never changes the verdict, the exit code or the words of the refusal. Measured on a
loopback node, one delivery — building the runner, staging it and running the command — takes
about 0.7 s.

New writers emit `release.verified/v4` only after parsing an already persisted verified lifecycle
receipt. It carries a path-independent receipt reference (`sha256` + `attemptId`), stable release
identity, candidate evidence, stages, duration, complete typed availability evidence and the
actual `processActivation` matrix, plus the release intent and release content the receipt carried.
Historical `release.verified/v1`, `v2` and `v3` records remain readable and retain their historical shapes; they are never upgraded by inventing
missing downtime or activation evidence. The deterministic logical event id is unchanged, so
reconciliation returns an existing retained v1/v2/v3 event instead of creating a second release
verdict.

## A release that arrives without asking

A node tells the topic `releaseLifecycleTopic` about each release the moment a journal says something new:
`node-release-news/v1`, one signal with the release in it. It is the same for a deployment and for a
publication, for a success and for a failure. Nobody has to read anything after it, and nobody has to ask by
the clock.

| Field | What it says |
|---|---|
| `node` | The machine that made the releases, by the name it gives itself |
| `releases` | Each release that said something new, whole as it stands now: the record of [release-history.md](release-history.md), with `id`, `kind`, `identity`, `version`, `outcome`, `stage`, `reason`, `actor`, `startedAt`, `finishedAt`, `durationMs`, `summary` |
| `failureNotes` | Each [note on a failure](release-history.md#why-a-release-failed) that was written or withdrawn, also of a release told long ago |
| `after` | The mark the signal before this one ended with |
| `mark` | The mark of the history with these releases in it |

A release is told when it begins, at each stage and when it ends, always under the same `id`. The end is the
signal whose release has `finishedAt`; a record that comes a moment later, such as the measured stages, tells
the same finished release once more. Who announces an end announces an `id` once.

A subscriber reads the history once, when its subscription stands, and lives on the signals from there:

```ts
import { readReleaseHistoryPage, readReleaseNews } from 'stitchdevkit/release/read-only';

const reading = readReleaseNews(event.data, mark);
if (reading.status === 'new') {
  take(reading.releases, reading.failureNotes);
  mark = reading.mark;
}
if (reading.status === 'missed') await catchUp(); // readReleaseHistoryPage(client, { after: mark, failureNotes: true })
```

| `status` | What it means |
|---|---|
| `new` | Take `releases` and `failureNotes` and keep `mark`. Nothing was between it and the mark held |
| `known` | The reader has it already: the signal came twice, or its reading was ahead of it |
| `missed` | Something was in between, or the change was too much for one signal: read once `after` the mark held |
| `other` | Another signal of the same topic |

The mark is kept with what was taken, so a link that broke in the minute of a release costs one reading when
the subscription stands again, and the release is taken once. A `gap` of the wire asks for the same reading.

A node that tells its releases says so: `node.capabilities` of its snapshot lists `node-release-news`
version 1. Without it the silence of a topic means nothing: the node runs an earlier DevKit, or its profile names
no topic or no socket, and its releases are read from the history. A node has one mark for everything it made:
deployments and publications are changes of one history.

The node remembers the mark of the last signal the broker took, in `news-sent.json` beside the history. A
signal that was not taken is sent again after 1, 2, 4, … 30 seconds, together with what came after it, also by
a service started anew. What was released before the topic began is not told: it is in the history. More than
50 releases at once, or more than a signal carries, are one signal with nothing in it, and it reads as `missed`.

Measured on a node with a publication journal of fifteen thousand records, from the end of a release to the
broker: 54 to 139 ms, of which 20 to 100 write the record, 18 to 85 take it into the history and 4 to 14 send it.

## Delivery of the latest journal change

The journal remains the single source of truth. The engine sends a bounded fail-open
`release-lifecycle-change/v1` as a fast signal after a lifecycle append; the result
is recorded in `lifecycleNotification` and does not change the release verdict.

The resident node service independently observes the catalog, accepted checkpoints and the directories of
owner journals through file events. The subscription is set up before reconciliation; at start
a catch-up is performed first. New journals, atomic rename, replacement of directories and retention
go through the same path. The initial registration of a journal precedes its first append.
In idle there is no timer-based reading of the journal and no starting of child processes.

The durable pending is the node journal itself, not a separate queue the writer must manage to
fill after an append. Its sequence and the digest of the retained records are compared with
`node-release-observation/wakeup-ack.json`. The digest also notices the restoration of a record without
a cursor change. The resident publishes a coalesced `node-release-observation-change/v1` to the same
operator-owned `releaseLifecycleTopic`: `catalogRevision`, `appendedRecords`, `nextCursor`.
The payload is a hint, not release data; the subscriber reads the journal from its own cursor.
The coverage includes lifecycle, verified, application stop-ready and journal controls.
It speaks of the journals of the deployments, for whoever keeps a copy of the observation lane. Publications are
told by `node-release-news/v1` above.

On shutdown the lifetime AbortSignal cancels the wait of a background reconcile on the catalog/index
flock and a queued publication on the node-state publisher lock. The binding cancels the queue before
the transport is closed, so close does not wait for the full lock admission budget. The standard AbortError
does not become a wakeup failure; an unconfirmed publication stays available for replay.
The installer keeps the catalog fence for the whole restart and does not wait for a worker waiting for this
same lock. Cancellation does not interrupt an already admitted write and does not release a foreign lock;
close waits for its completion. After the stop, reconcile starts no new publication. An unconfirmed
head stays in the journal and is delivered at the next start.

The ack is saved atomically and with fsync only after a positive answer of the transport and only
for the head that was sent. An append during sending stays pending. A crash before the ack leads
to a safe repeat with a new publisher sequence; release records are not duplicated. A refusal
or an unknown outcome leaves one coalesced pending head: retry after 1, 2, 4, …, 30 seconds,
only while work is pending. A file watcher error ends the resident with a non-zero code;
the standard supervisor restarts it with a catch-up. The transport outcomes `refused`, `not-sent`,
`unknown`, `delivered` are kept separately in `release-lifecycle-delivery.json`.

Wakeup diagnostics are bounded: the first cause carries a fingerprint, the number of issues and up to three
bounded UTF-8 samples; a repeat carries the fingerprint and a growing attempts counter, without the full
ZodError.message. Line breaks and terminal control characters do not get into the diagnostic line.
After a successful reconcile/publish/ack one recovery message is issued. A change of cause opens
a new incident. The user's onError receives the original error of every attempt.

The guarantee requires a working resident/supervisor, a local filesystem with correct
watch events and a recoverable Wire transport. A broker ack is not a confirmation of
processing by a particular subscriber: the consumer is responsible for reconnect/gap catch-up and a durable
cursor. A consumer audit timer is not needed to repeat an unsent publisher tail.
A damaged ack/index is explicitly diagnosed and not taken for an empty successful journal.

The topic stays episodic: there is no heartbeat and no artificial events between changes.
`releaseLifecycleTransport` binds it to a node-owned Unix socket of the
`stitchwire-events/v1` library. Without a topic/adapter the resident publishes nothing;
`available` means that the socket exists, not proven delivery.

### Native Mac binding

The operator profile is in `Library/Application Support/StitchDevKit/apps/profile.json`
of the home directory of the user under which the resident is installed. Linux uses
`/etc/stitchdevkit/profile.json`. Pointing at another user's socket or changing the
identity while setting up delivery is not allowed.

1. In the existing profile set `releaseLifecycleTopic` and `releaseLifecycleTransport`
   with `kind: stitchwire-events/v1`, an absolute `socketPath`, `timeoutMs` (1000–60000)
   and `maxConcurrentNotifications` (1–32). The other fields are kept.
2. With the Wire owner, arrange a publish grant for the node producer on the exact topic and a subscribe
   grant for the reader. For catch-up, caller/target grants on
   `devkit-node-observation` / `node-release-observation-read` are needed separately; receipt/log operations
   are allowed separately, if the consumer uses them.
3. Run the published `devkit apps-install` as the Mac installation user,
   keeping the existing identity/profile settings. The installer keeps the operator
   sections, updates the generated node-plane manifest and the resident service. The manifest is not
   edited by hand; there is no special new CLI flag for the binding.
4. Check the binding through the node plane, then the actual sending and the cursor catch-up.
   `available` without a `release-lifecycle-delivery.json` with the status `delivered` confirms
   only the socket. For idle acceptance, wait for the ack of the current head and check the absence of
   periodic journal reads. A publication with a refusal leaves a pending, not a green delivery.

The adapter uses `@stitchwire/client` for Door 7. The package manifest pins the client and the
lockfile records the registry integrity. One scoped client borrows the node agent's persistent
connection. Notification delivery starts no child process and holds no
stdout or stderr buffer. The node owns one durable publisher boot and monotonic sequence per topic.
The next sequence is committed under the node state lock before dispatch, so overlapping release
processes cannot duplicate it and timeout-after-dispatch leaves an explicit gap rather than a blind
replay.

The profile bounds the library client to 1–32 concurrent notifications and a 1–60 second deadline;
the adapter additionally caps the notification at 64 KiB and the acknowledgement/diagnostic at
16 KiB/1 KiB. Capacity has no hidden queue. `close()` rejects new work, aborts active socket work
and settles every tracked publication before runner exit. Transport failure retains the SDK's
`not-sent | unknown` delivery certainty in attempt diagnostics without changing the release verdict;
the durable owner journal and cursor remain the recovery path.

An installed command-backed profile remains parseable only for a safe operator cutover. Current
bytes never execute that command or fall back to the CLI: discovery reports the binding unavailable
and keeps cursor-read active until the root-owned profile declares the local Unix socket.

Node plane and observation-source reads expose `not-declared | not-configured | available |
unavailable` together with the adapter id. Availability means the declared path is a Unix socket at
the time of the read or install; actual delivery remains per-transition evidence. A vendored runner
must adopt the suite containing this binding: updating only the installed node surface cannot change
old runner bytes.

Subscribing is optional and always has been. The journal is the truth and the notification carries
the cursor, so a consumer may subscribe for latency or read the lane on its own schedule; the lane
is the path that has to work when the bus does not. Reading the lane is not the lesser choice.

## A run that cannot close itself

A run is closed by the process running it. When that process stops existing — killed, host
rebooted, terminal closed — nothing writes the terminal transition, and the attempt it left behind
says `running` forever. Measured on a live node: four transitions in seventeen seconds, then
silence; nine minutes later the next run on the same deployment reached `verified` while the first
was still reported as in flight, and would have been indefinitely.

That leaves a reader with no way to tell a slow stage from a dead run, and with two concurrent runs
on one deployment — a state that does not exist. The fix is not a silence threshold: a threshold
chosen by a reader is either shorter than a slow stage or too long to be useful, and either way it
reports a guess as somebody else's state.

Instead the next run on the same deployment closes what it finds, before it writes anything of its
own. `closeAbandonedAttempts` reads `active.json`, tests the recorded pid with signal 0, and closes
every attempt still marked `running` that is neither the live one nor its own. Closing writes the
attempt as terminal `abandoned` with `abandonment: { reason: 'process-gone', lastTrustworthyAt,
observedAt }` and publishes one `release.lifecycle/v1` event whose `state` is `abandoned`.

Two timestamps rather than one, because they answer different questions. `occurredAt` and
`finishedAt` are the last moment the run is known to have been alive, so the duration is measured
rather than invented; `observedAt` is when anybody found out. The event id differs from the
`running` one it replaces, so the journal keeps both and deduplicates a second closing attempt.

`abandoned` is settled, which is also why it stops holding disk: `running` is a hard retention pin,
so before this a dead run kept its generation and its invocation pointer forever.

## Bounded receipt read

`createVerifiedReleaseReceiptReader` binds the trusted owner runtime root once. Each read then
accepts only the retained journal `cursor`, receipt digest and attempt id from a v2/v3 event; the
remote caller cannot provide a root, path or command. DevKit performs one exact journal lookup,
proves that the cursor still references the same digest/attempt, derives the immutable lifecycle
receipt from the retained attempt id and complete byte digest and checks size before reading at most 1 MiB. It
then verifies SHA-256 and parses the exact lifecycle receipt schema. The receipt's cleanup report
is read across writer generations: a runner the node does not control keeps writing receipts with
the suite it vendors, and generations before the maintenance reference omit the `evidenceReference`
key entirely, so absence parses as `null` while a present value stays shape-bound.

The typed result distinguishes `ok`, `unknown-digest`, `expired-retention`, `oversized`,
`digest-mismatch`, `corrupt-event` and `invalid-receipt`. `ok.bytes` are the exact UTF-8 receipt
bytes, so a remote consumer can independently recompute the digest. No producer filesystem path is
returned. Once the referenced cursor or receipt leaves retention, the same reference returns
`expired-retention`, not an empty or fabricated receipt.

Remote consumers adopt the contract in one direction: replay the journal, use v2/v3 complete
availability object for downtime claims, and pass that record's cursor plus receipt reference to
the bounded reader. A v1 record remains a historical verified verdict, but its status-only
availability cannot prove either zero downtime or a measured interruption. On `ok`, the consumer
recomputes SHA-256 over `bytes` and parses the exported lifecycle receipt schema; every other typed
status is non-evidence rather than a reason to fall back to SSH or arbitrary file reads.

Only v3 carries actual component activation. A notifier may distinguish `reconcile`, `reload` and
`skip` from `payload.processActivation`; a plan or a v1/v2 event is not evidence that an action
really happened.


From 0.223.0, the writer preserves exact receipt bytes at
`state/runtime/receipts/artifacts/<attempt-id>/<digest>.json` before updating `<sha>.json`,
which remains the latest serving/capacity view. Two attempts of one SHA have distinct evidence.
The reader verifies the journal binding, byte digest and receipt identity. A SHA file whose attempt a valid later attempt overwrote yields
`expired-retention` with `attempt-overwritten`. Neither a new attempt nor a rebuild
reconstructs bytes that are already lost.

New opaque receipt/log references bind owner identity, owner cursor, event id and artifact digest,
independently of node sequence. A remembered node address can be read with optional
`relocation: {nodeCursor, identity, ownerCursor, eventId, sourceDigest, artifactSha256}`.
Both old address and cursor must be retained as expired, their original opaque binding must match,
and the exact current owner record must reproduce `sourceDigest`. The result preserves the
requested reference and returns `node-release-artifact-relocation/v1` with the old and current
addresses. Foreign identity, cursor, log/receipt digest or source cannot obtain relocation.
These pure request/proof schemas (`NodeReleaseArtifactOriginSchema`, `NodeReleaseArtifactRelocationSchema`) are exported by `stitchdevkit/release/read-only`.

Publication producers retain the first occurrence timestamp when retrying the same transition.
Task-result publication retries compare every frozen build and registry binding, retain the first
proof bytes and their observed/verified timestamps, and reject a changed binding. The journal
still compares the complete source body; it does not exempt temporal fields from raw-record
collision detection. A producer retry therefore preserves its original evidence.

## Availability

An optional `availabilityMeasurement` policy references a declared probe identity and supplies an
external sampler closure whose URL and secrets remain consumer-owned. Sampling starts before auto
activation and stops after fresh verification. Failed readiness samples own the half-open interval
until the next ready sample. Only complete coverage produces `measured`, including honest zero
downtime; incomplete windows and observer errors keep `interruptionMs: null`. The evidence schema
requires ready + unready counts to equal the total sample count, intervals to be chronological and
inside coverage, and `interruptionMs` to equal their exact duration sum.

A project whose public path is a set of HTTP addresses does not write the sampler:
`httpAvailabilityMeasurement({ probeId, targets: [{ id, url, status?, body?, headers? }], sampleIntervalMs, preWindowMs, postWindowMs, timeoutMs, requestTimeoutMs?, answerBoundMs? })`
from `stitchdevkit/release` samples every target in parallel, uncached and without following redirects,
each request with a deadline (`requestTimeoutMs`, 700 ms when not named) and with the target's `headers` (what a
target needs of a request, such as a `host` or an authorization, is said there), and is `ready` when each answers the
expected status (200) and, when `body` is a schema, a JSON body it accepts; otherwise the reason names
each failing target with its status or the class of the transport failure. `sampleHttpTargets` is the
same sample for a project that reads that health between releases; it waits only for the deadline
unless it is given an `answerBoundMs`.

The deadline separates a fast answer from a slow one, not an available path from an unavailable one.
A request that misses it is not aborted: it waits up to the answer bound, `answerBoundMs`, and when
not named ten sample intervals within `timeoutMs`, never less than the deadline. Ten intervals keep a
slow sample from stretching the grid more than tenfold while still waiting out a restart that holds
requests for seconds. A ready answer in that time is a `ready` sample with `slow: { answerMs, deadlineMs }`;
a refused or reset connection, a wrong status or body, or no answer within the bound (`<id>: no answer
within <bound>ms (TimeoutError)`) is `unready`. The measurement tells the observer its bound
(`sampleTimeoutMs`, the bound plus one second for the sampler to turn its own abort into a verdict),
so a slow sample is not cut short as an observer error. Measured on a production node before this:
three probe requests over a 2.5 s deadline were printed as 16.6 s of interruption on a 3 s grid while
an independent client sent 3078 requests through the same window and every one was answered 200,
the slowest in 11.2 s; a single-instance service paused while it restarted and the traffic switch
held its requests.

The observer takes one sample at a time, the next one interval after the last answer, so samples never
overlap and a slow one stretches the grid instead of stacking requests. Past `sampleTimeoutMs`
(`min(sampleIntervalMs, timeoutMs)` for a policy that names none) it records an observer error and
aborts the signal it passed the sample. `stop` lets the loop's sample in flight finish before it takes
the last one, so the record stays in the order it was sampled and no request outlives `stop`.

A sampler answers `'ready' | 'unready'` or `{ status, reason, slow? }`, and is handed
`{ signal }`, aborted when the observer stops waiting for it. The reason is the probe's own
account of the failure, bounded at 200 characters and four per outage, deduplicated and taken from
the onset; it is attached to the interval it explains and discarded beside `ready`, where it would
explain nothing. Printing it instead does not work: the durable attempt log is a stream of events
belonging to spawned commands, so a `console.log` from inside a consumer-owned sampler reaches the
terminal and nothing else. The exception behind an `observer-error` is kept for the same reason —
it invalidates the whole record, so it is the one message worth having.

`interruptionMs` is an upper bound and not a duration. A failed sample owns the interval until the
next one because recovery was never observed, so nothing shorter than one step of the grid can be
recorded at all, and in practice an outage of one failure is about the grid plus the probe's own
time wide. `resolution` therefore carries `sampleIntervalMs` and the slowest sample observed, and
each interval carries `unreadySamples` — the grid alone cannot separate one slow answer from six
consecutive failures, because both produce the same number. `resolution` is `null` on records
written before it was measured: the interval those samples used is not recoverable, and inventing
one would make the error bar a fiction.

Slow answers are counted apart: `slowAnswers: { samples, slowestAnswerMs, deadlineMs }` names how
many ready samples were answered after their deadline, the slowest answer and the deadline it missed.
They are counted among `readySamples` and enter no interval, so `interruptionMs` stays the bound on
time nobody was answered. The field is optional and absent when there were none, so a record without
slow answers is the record an older writer wrote, and an older reader drops it and still finds its
counts summing. A slow answer is an optional field on a `ready` sample rather than a new sample
status for the same reason: a reader that knows `ready | unready | observer-error` still reads it,
and reads it as ready. The release line says both apart: `no interruption observed · 3 slow
answer(s), slowest 4.5s over a 2.5s deadline`, and after an outage the same clause follows the
interruption.

Observation append or sampler failure is fail-open for the release verdict and is recorded as
`observationFailure` or `observer-failed` evidence.

## What a node believes about its own runs

The lane is a stream of events, and the question people ask of it is "did this run finish". Folding
events into runs is therefore done by the node as well, through `node-release-runs-read`
(`effect: 'read'`, so it can be authorized for a reader), keyed by
`identity × invocationId × attemptId`. Each run carries its state, stage and ordinal against the
run's own declared stage count, whether that state is terminal, and the cursor of its last event —
which is what makes a consumer's summary diffable line by line rather than by retelling. Without
it a consumer folded the journal itself and its answer could only be compared with another opinion.

Paging is walked inside the command, because a run spans pages and a fold of one page is not a
fold. A lane that refuses to continue is named rather than folded as though it had: an empty answer
produced by an unreadable lane is indistinguishable from an empty lane.

Reading cannot skip. The reader locates the given cursor in the ordered record array and takes
consecutive records from the next one; `nextCursor` is the cursor of the last record *delivered*,
never the head. An unknown cursor answers `unavailable/index-unavailable`, an expired one answers
`expired-cursor` with the first still available, and a control record stops the page rather than
being stepped over. A reader can fall behind; it cannot step over. A consumer that treats a non-`ok`
status as "nothing new" rather than "the lane refused" is the one way to appear stuck without being
stuck.

A failed terminal transition binds its primary log to the stage that failed, including that
stage's own ordinal. Cleanup is a second bounded log reference on the same event and keeps its own
`cleanup` identity. The log reader accepts either emitted digest through the same opaque lifecycle
cursor, but never combines the failed stage name with cleanup bytes; contradictory primary identity
still returns `identity-mismatch`.

There is no heartbeat inside a stage. The durable lane remains episodic — one event per transition.
Live liveness is a separate bounded read: `node-release-runs-read` returns the catalog/checkpoint
sources' typed control snapshots alongside the durable fold. `running` and `publisher-gone` carry
the pid-bound control, stage, last progress time, measured silence and the stage-owned
expected-silence bound; `idle` carries only its observation time. The reader reports facts, not a
health verdict, and accepts no caller-selected runtime path. A disappeared publisher is therefore
visible before a later release records `abandoned`, while an idle period between releases writes no
heartbeat events and remains ordinary emptiness.

## Owner suite publication lane

The application-deployment journal above is separate from the records of a root-owned owner
transaction that publishes a suite into an internal origin. Those use the exported
`canonical-release-transaction-event/v1` contract, and a node reads what such a transaction left
([`release-origin.md`](release-origin.md), "Owner transaction records on a node"). Both lanes are
evidence-only and use opaque cursors, but their identities and receipts are never interchangeable:
application events bind an attempt and production project, while owner events bind the suite
transaction invocation, candidate SHA and signed internal-origin channel. DevKit's own release
writes to the publication journal, not to the owner lane.

## Node delivery index

The resident reads the index whole once. After that a pass adds the new records to the state it holds, and
validates and encodes only those. It reads the files again when `index.json` or the directory
`source-evidence` is not as it left them, when a retained event has no captured evidence, and after a pass that
failed.

### Full source evidence across SDK generations

From 0.223.0, `nodeReadRequest({operation: 'node-release-observation-read', after: null,
limit: 100, includeSourceEvidence: true})` uses the existing resident/Wire read lane. Requests
without the flag retain their previous response shape and bounds. The event's optional
`sourceEvidence` separates its complete owner JSON from the SDK's projected `event`.

`available.source` is `observation-source-evidence/v1`: owner identity and cursor, algorithm
`canonical-json-sha256`, the complete JSON `record` and its digest. Unknown fields remain in
that record. Hash canonical JSON of the entire record, including its journal envelope; hashing a
schema projection can add defaults or drop fields and therefore does not identify the source.
The source identity, event, invocation, attempt, SHA and owner cursor must match the node event.
`acceptedProjectionDigest` identifies the first node projection and is never replaced by a
later SDK. Immutable artifacts under the node index's own lock preserve both digests when an
older SDK rewrites its derived index. Compaction removes only proofs of explicitly expired events.

Legacy source evidence is reconstructed only when its exact retained projection is reproduced.
A missing owner or a different historical projection remains `unproven`, with an explicit reason;
a later SDK cannot certify the original bytes by hashing its new projection. A changed retained
source produces `source-evidence-collision` with both digests and owner cursors, preserving the
first accepted event. Invalid proof bytes refuse; absent history never becomes an accepted duplicate.

### History across an identity change

A committed identity-cutover receipt binds the source/target identity, the previous runtime root and
the `observationHistory.throughCursor` of the moved journal. The preview includes the journal digest;
execute recomputes it under the catalog/journal locks. Reconcile takes the catalog lock before the index
lock, so it does not see an intermediate catalog record inside the cutover transaction.

An event of the old identity is accepted only within the sealed owner cursor along the chain of
committed receipts ending at the current catalog deployment. The identity and the content of the event
do not change. Indexed references to receipts/logs keep their cursors; the runtime root changes
only when the original event matches in the moved journal. A record of the old identity after the
boundary stays `source-identity-mismatch`, even if its timestamp is dated in the past.

Accumulated mismatch controls are recovered by local owner commands:

```bash
apps observation-cutover-preview RECEIPT_UUID
apps observation-cutover-recover RECEIPT_UUID PREVIEW_DIGEST
```

The preview changes nothing in the catalog, index, receipt or events. It checks the current catalog,
the committed receipt and the retained owner journal and shows the actual numbers of controls/events,
recoverable events, duplicates and references to move. A receipt without a sealed boundary
needs an inactive checkpoint of the source identity: its owner cursor pins the end of history;
the corresponding retained prefix must belong to this identity and precede the commit receipt.
The boundary is never derived from a timestamp alone. A damaged event, a foreign receipt, missing
proof or unknown index fields give a typed `refused`.

Execute takes the locks in the order catalog → owner journal → node index and recomputes the preview.
A change of any input gives `stale-preview`. Before publishing the updated index, execute validates
every recovered event against any existing `source-evidence/<dedupeKey>.json` artifact (refusing on a
digest conflict before writing anything) and atomically writes the missing or reconstructed source
evidence from the exact raw owner journal record, so `node-release-observation-read` with
`includeSourceEvidence: true` and `verifyNodeSourceEvidence` succeed immediately without waiting for a
separate reconcile pass. The result is published by one fsync/atomic rename of the
index: a failure before the rename leaves the previous index, after it an entirely new one exists. A
control turns into the original event with the same sequence/cursor, keeping the original control in
`recovery`. If the event is already in the index, the control stays as a resolved audit record and no
longer blocks reading; the reader passes it without delivering the event again. Accepted events, consumer
checkpoints, the owner journal and the original cutover receipt are not rewritten. A repeated execute
without new changes returns `unchanged`.

When a deployment was renamed by moving its runtime journal and retiring the old identity without an
identity-cutover receipt, the retained prefix of `source-identity-mismatch` controls is recovered by the
paired owner commands:

```bash
apps observation-retired-source-preview \
  --source-project OLD_PROJECT --source-deployment DEPLOYMENT --source-environment ENV \
  --target-project NEW_PROJECT --target-deployment DEPLOYMENT --target-environment ENV
apps observation-retired-source-recover \
  --source-project OLD_PROJECT --source-deployment DEPLOYMENT --source-environment ENV \
  --target-project NEW_PROJECT --target-deployment DEPLOYMENT --target-environment ENV \
  --request-id REQUEST_UUID --expected-preview-digest PREVIEW_DIGEST
```

Preview and execute take locks in the same catalog → owner journal → node index order and read the
source's retirement receipt without acquiring the retirement lock. Recovery requires the target to be in
the catalog, the source to be absent from the catalog with a complete deployment retirement receipt
covering every retirement step, an inactive and unaccepted source checkpoint whose `ownerCursor` pins
`throughCursor`, a target checkpoint already at or past `throughCursor` on the resolved target runtime
root, and the retained owner journal prefix through `throughCursor` whose every record belongs to the
source identity and occurred at or before `retirement.completedAt`. Historical retained events rebound to
the target root accept projections matching `statableProjectionDigests`. Any record carrying the retired
source identity after `throughCursor` remains `source-identity-mismatch`. Source evidence artifacts are
validated and persisted before the atomic index replacement using the same schema and conflict rules as
cutover recovery.

Recovery restores only proven identity-mismatch controls. Retention gaps and other
damage stay visible. The owner journal is bounded to 100 000 retained entries per preview;
exceeding it does not turn into partial success. For cutover recovery, the proof of the old boundary is
kept in the index (`state.cutoverHistory`) and used after a restart. Retired-source recovery writes no
extra boundary field into `index.json` (preserving compatibility with existing node readers) and relies
on the target checkpoint's `ownerCursor >= throughCursor` and the resolved controls across restarts.
Before recovery all writers of this index must support 0.169.0:
older writers drop fields unknown to them when writing. Production recovery and the check of
consumer cursor movement are performed after this version is installed; a local preview does not replace
them.

### Delivery

`createNodeReleaseObservationExporter` binds the authoritative host application catalog and one
node-owned state root. It discovers every registered runtime root from that catalog, replays only
schema-valid `release.lifecycle/v1` and `release.verified/v1|v2|v3|v4` records, and assigns a durable
monotonic `nro1_*` cursor after the complete record has entered an atomically replaced, fsynced
index. Ordering is catalog identity plus owner cursor, never wall-clock time. The application
journal remains evidence authority; node state is an idempotent delivery index keyed by
observation identity plus owner `eventId` and can be rebuilt from retained journals.

The native runner derives its observation root from the resolved node context. The installed
profile and state root use the platform's canonical node journal; a custom profile or state root
uses `<nodeStateRoot>/node-release-observation`. An explicit `--node-observation-state-root`
overrides this derivation. Isolated native runs therefore own their checkpoints and cleanup
without registering a temporary runtime in the ambient node's journal.

Per-source checkpoints make restart and concurrent reconciliation convergent. A newly registered
application contributes retained history without an installer or transport change; retirement
stops discovery but leaves exported history immutable. Source expiry, corrupt records, identity
mismatch, unavailable roots and registration conflicts enter the same sequence as explicit
`gap | corrupt-record | unavailable` boundaries. A consumer must acknowledge the boundary cursor
before replay continues, so a gap can never masquerade as an empty successful page.

An `unavailable` boundary of a source holds that source only. A consumer acknowledges it as it
acknowledges a gap — by reading after its cursor — and reads every other deployment on; the
source's own records follow once its journal is followed again. Standing on it until it resolves
held the history of every deployment of a node for seven hours behind one root removed by hand.

A journal that went back behind what the node read of it — the deployment's root removed, or
removed and made again by its next release — is held as `unavailable` rather than read on from the
node's old cursor, which would hand over only its records after that cursor and lose the ones
before it without a word; the check is made whenever the journal is walked, so a root removed and
made again between two passes is held as well. Its page carries `repairCommand`, the node command
`observation-journal-reseal --project <project> --deployment <deployment> --environment
<environment>`: under the index lock it appends a `gap` (`source-record-missing`, with the new
journal's first cursor) and follows the journal from its start, so the deployment releases on under
its name; a journal that did not go back is refused (`journal-intact`), and so is one the node no
longer follows because its deployment was retired (`source-not-followed`). `--dry-run` answers what the
reseal would seal and from which cursor it would follow, and writes nothing. A release refuses to
write the first record into such a journal (`node-observation-journal-regressed`, naming the same
command); a node index the release cannot read leaves the release alone.

A deployment removed by hand is not a journal that went back. When the node has read its journal,
the catalog no longer holds it and its root is gone, no journal will come back to follow, and a
reseal would only follow an absent root and stand `unavailable` again. Its page therefore carries
`retireCommand` instead of `repairCommand` (`deployment-retire … --reason runtime-root-removed`), and
the reseal refuses it (`deployment-removed`) with the same command. A first attempt whose root was
never made has nothing read and is not called removed, and a root the node cannot stat is not called
gone. `deployment-retire --dry-run` previews a retirement before it runs: the catalog entry and the
units it stops, the root and whether it is on disk, the routes it forgets, the ports it releases,
whether the node still follows the journal and any receipt already there; nothing is written.

Each native invocation registers discovery before its first lifecycle append and remembers a
successful registration only in its own run context. Later transitions append and notify without
reclaiming checkpoint membership from catalog reconciliation or retirement. Exceptions and a
conflicting runtime root remain retryable; the attempt carries the discovery failure without
changing its release verdict. A new invocation registers independently after process restart.

Explicit `deployment-retire` ends both catalog membership and accepted first-attempt membership,
including a source registered before its deployment entered the catalog. Catalog and index locks
fence checkpoint deactivation; a current catalog entry refuses observation retirement. Resolution
still requires the matching completed owner retirement receipt with every step recorded. Missing
runtime bytes or absent catalog membership alone never resolve a barrier. The reader returns
`resolved-control` at the original control cursor, allowing replay to continue without changing
records or consumer state. A newly accepted source takes precedence over an older retirement
receipt and remains subject to normal source verification.

A source that is no longer followed and is absent from the catalog, but has no complete receipt,
is a retirement that stopped half way, or one made by calling its step directly. The reader standing
on its refusal gets `unavailable` with `retireCommand`, the `deployment-retire` invocation for that
identity with `--reason retirement-not-completed`, runnable on the node as written; once the whole retirement has left its receipt the same read answers `resolved-control`.
A retirement is therefore proved by reading from the cursor a consumer stands on, never only from
the start of the journal, which has no refusal to resolve.

Verified v2/v3 records and available lifecycle logs receive `nrr1_*` and `nrl1_*` references.
Resolvers first recover the retained indexed event, revalidate its application identity, owner
cursor, invocation, attempt and digest, then delegate to the existing fixed-root receipt/log
reader. Log continuation uses node-owned `nlc1_*` cursors; neither an owner cursor nor filesystem
path becomes remote authority. Node compaction expires cursor and evidence references explicitly.
Pages are capped at 500 records and 1 MiB; receipt and log readers preserve their stricter owner
bounds and typed failures.

The surface is fixed, and since revision 3 most of it is contract operations rather than
installed commands. A consumer authorizes the service and calls:

- `node-release-observation-read` — `{ after, limit }`
- `node-release-receipt-read` — `{ reference, maxBytes }`
- `node-release-log-read` — `{ reference, after, maxBytes, maxLines }`
- `node-release-live-log-read` — `{ reference, after, maxBytes, maxLines }` (bounded unary snapshot/poll over live stage logs, advertised in `node-plane-manifest/v1` `capabilities` while keeping `NODE_OBSERVATION_REVISION = '4'` and `RESIDENT_READ_OPERATIONS` unchanged; supports `AbortSignal`, oversized single-line truncation, `nodeId` stamping from the resident profile, and lazy reconcile only on `unknown-reference`)

Two installed commands remain alongside the contract operations: the maintenance receipt reader has
no contract route yet, and `node-release-log-follow` remains the streaming follow CLI over the same
node-owned `nfc1_*` cursors:

- `node-maintenance-receipt-read --reference OPAQUE [--max-bytes N]`
- `node-release-log-follow --reference OPAQUE [--after OPAQUE] [--follow-ms N]`

## Browser-safe release contracts and receipt verifiers

`stitchdevkit/release/contracts` exports the pure schemas and cryptographic verifiers for release
observation pages, verified release events (`v2`, `v3`, and `v4`), verified release receipts,
publication runs (`publication-runs/v2`, including `status: 'oversized'` and `PublicationCursorSchema`),
node targets (`NodeTargetsReadResultSchema`), and live-log reads (`NodeReleaseLiveLogReadInputSchema`).
Its runtime import graph carries zero `node:*`, `Bun`, `process`, `Buffer`, or `stitchkit` modules
(only `zod`), backed by a pure FIPS 180-4 SHA-256 implementation (`sha256-pure.ts`) and pure
`canonicalJson`, so browser dashboards and edge readers validate wire payloads and verify evidence
without pulling Node-only `stitchdevkit/release/read-only`.

Two pure receipt verifiers prove a verified release receipt payload against its verified release
event (`release.verified/v2`, `v3`, or `v4`), applying historical defaults (`servingDigest`,
`publication`, `releaseIntent`) and returning either `proved` or one of five exact refusal codes:

- `verifyReleaseReceiptEvidence({ event, receipt })` — synchronous verifier using pure SHA-256.
- `verifyReleaseReceiptEvidenceWeb({ event, receipt })` — async verifier using Web Crypto SHA-256.
- `verifyNodeSourceEvidence(record)` — proves node source evidence digests purely in Node or browser.

A caller cannot steer any of them at a path, a root or a command. The commands enforced that by
refusing those options; the requests enforce it by having no such field.

The maintenance reader accepts only a content-bound `nmr1_*` reference emitted by completed
durable cleanup. It resolves through the registered deployment catalog and fixed owner roots, and
returns typed unknown, expired, oversized, corrupt or unavailable outcomes. Missing references and
retired activation evidence are unsupported bytes and fail closed. The temporary fleet audit and
pruning commands were removed after every owned node proved that active, rollback and retained
evidence uses the current contracts; that proof bound the evidence stored on nodes, not the
receipts future runner generations write, so the receipt read keeps accepting the cleanup report
form those generations emit.

### A running stage has a log

The first production lifecycle transition carries `liveLogReference`, derived from the
deployment identity, invocation, attempt and exact SHA. It is not a sealed artifact reference.
`node-release-log-follow` resolves it only through the node's registered observation sources and
the engine-owned invocation pointer. A caller cannot provide a runtime root, log path, executable,
socket or shell fragment.

The log of a release is read as one, from the first line: the build made ahead for it (`prewarm` of the same
commit), its earlier attempts, then the attempt it ended with. It is read the same way after the release ended, as
long as the node keeps the files. A line longer than `maxBytes` is a page of its own, so every page of a log that
has more moves the cursor. The `logArtifact` of an event is one stage of it, sealed by its digest.

The growing JSONL remains append-only and redacted before it reaches disk. Output records preserve
`stdout` and `stderr` independently; incomplete lines keep separate bounded carries and oversized
progress lines become explicit fragments. Snapshot and follow use the same node-owned `nfc1_*`
cursor. Results distinguish `waiting`, `live`, `ended`, `truncated`, `expired`, `gap`, `denied` and
`unavailable`. A slow or disconnected reader owns only its bounded read process and cannot block
the release writer.

The fixed StitchWire stream profile is `release-log-follow`: stdin contains the typed selector and
cursor, caller arguments are disabled, NDJSON stable cursors are enabled, and timeout, bytes and
concurrency are bounded by node policy. The node plane advertises this profile and the installed
`node-release-log-follow` operation as one capability. A broker disconnect resumes from the owner
cursor; broker retention is never the release log's retention authority.

The installed producer emits StitchWire frames `{data,cursor}`. `data` is the serialized typed
`node-release-log-follow/v1` payload and `cursor` is the same owner-issued `nfc1_*` value accepted by
the next request. Waiting on an empty, still-running log issues the offset-zero cursor before the
first byte arrives; terminal errors receive a stable terminal frame cursor and never masquerade as
resumable log progress. Direct local diagnostics opt into `--raw`; raw payloads are not the declared
Wire profile.

`bun run acceptance:live-log-wire` is the owner end-to-end proof. It runs the installed producer
through a real loopback StitchWire broker and two authenticated agents, observes stdout before the
command finishes, resumes on the owner cursor, preserves stderr provenance and drains the terminal
result. The fixture owns its temporary broker policy; fleet ACL is neither changed nor bypassed.

When the stage ends, the existing `nrl1_*` sealed reference and digest-verified artifact reader
remain historical evidence. Live follow never becomes a verdict and never weakens artifact digest
verification. A vendored runner released before this contract keeps working but emits no live
reference; updating only the node binary cannot invent capture in old runner bytes.

All four entrypoints live inside `stitchdevkit/release`, are declared by its package `bin` map and
are compiled by the convergent host installer into the same immutable version root as `apps`.
The source-snapshot owner installer publishes them together with the three canonical suite-release
readers and records the previous immutable command version before switching `current`.

StitchWire uses fixed read profiles with the same names. Each maps to one installed
binary, disables stdin and inherited environment, and bounds caller argument count/bytes, output,
timeout and concurrency. The binary then validates its exact flag schema; transport callers cannot
replace the executable, cwd, state root or catalog. Adding an application changes only the catalog,
never these profiles.

No command accepts a project root, path, executable, arbitrary command or environment override.
An optional bounded notification runs only after durable indexing and is wake-up acceleration;
failure is reported but cannot change application release evidence or verdict.

## Detached launcher admission and failure

Since 0.62.42, a verified portable artifact also contains `release-launcher-context.json` and
`release-launcher-guardian.js`. The context declares the runtime root without importing the
application runner. Before dispatch, the launcher reserves
`state/runtime/launchers/<invocation-id>/` exclusively, retaining the independent observer and
atomic/fsynced `evidence.json`. This directory is outside ephemeral artifact cleanup and systemd
unit collection. Duplicate invocation admission/start cannot overwrite its owner.

The launcher JSON reader uses a bounded stable descriptor read from `stitchkit/files`.
If an atomic publication changes the open inode during the read (`FILE_CHANGED`), it reopens
the file, up to three attempts in all. Unaccepted bytes are not decoded. Continuous change,
symlink/hardlink, an oversize, invalid UTF-8 and damaged JSON remain refusals.

The state model has two authorities: launcher `accepted → launcher-starting → terminal`, and
engine admission only after a correlated invocation pointer and attempt exist. `accepted` records
artifact admission before systemd dispatch; a successful dispatch acknowledgement does not prove
engine admission. PID plus host boot/process start identity distinguishes queued lock acquisition
from a dead guardian. Phase names identify lock-file evaluation, lock-wait configuration, actual
lock wait, engine execution and finalization.

Direct transport uses `observeDirectReleaseInvocation({ config, invocationId, sha })`. The same
public function resumes observation after interruption; it never dispatches or cancels execution.
SSH acknowledgement loss cannot trigger staging cleanup once dispatch may have transferred ownership.
One read is bounded to 10 seconds and 32 KiB, disconnected/start-not-observed grace to 30 seconds,
and total observation defaults to declared lock wait plus 3660 seconds. Callers may set a finite
`observationTimeoutMs` up to 24 hours. Expiry is `observation-unavailable`, not proof execution failed.

While it waits, the observer tells the operator where the release is. Once the engine has admitted
the attempt, each observation carries `progress`: the structural entries of the attempt's
append-only stage log (`attempts/<sha>-<attemptId>.log.jsonl`) after a byte cursor the operator
sends back — `stage-start`, `stage-finish`, `command-start`, `command-finish` and `failure`, with
stage, text, duration and exit code. Command output never travels. The node reads only whole lines,
at most 256 KiB of log and 24 events per reply, each text cut to 160 characters; `more` says the
log holds further lines, and the verdict waits until they have been handed over. The attempt file
is not the source, because it is rewritten whole and holds only the current stage: a command
shorter than one poll would never appear in it. The operator prints one line per event (the
`report` option, `console.log` by default) and nothing for an observation that brings none. The
verdict line names the stage the engine stopped at and the last command it ran in that stage, so a
failed release is named at its failed stage rather than at the cleanup that follows it. An observer
built before `progress` existed omits the field; the operator then prints only the verdict.

### The release progress stream for a program

`deploy` and `deploy --rollback` write the attempt's progress as an NDJSON stream with the schema
`release-progress/v1` (`ReleaseProgressEventSchema` from `stitchdevkit/release`). The file is
`--progress-file <path>`, without the flag
`<git-dir>/stitchdevkit/release-progress/<invocation>.ndjson` of the checkout the release runs from:
inside the git directory it is not seen by the release snapshot, the artifact staging and the ignore rules;
the last 50 streams are kept. The path is printed as the first line of the release
(`→ release progress: …`) and lies in `attempt.started`.

One model, two views. Every event is checked by the schema and appended to the file as one line in
one write; the line in the terminal is `renderReleaseProgress` of the same event. So the places that
printed progress (gate waves, release naming, node stages and commands) now report an event, and the
text for a person stayed the same byte for byte. The event envelope: `schema`, `seq` (from 1, without
gaps), `at`, `invocationId`, `phase` (`plan` → `local` → `node`). Only the release itself sets the phase:
`local` is the start of the source gates on the operator's machine, `node` is the launcher call, the same
fact by which the transport decides `launcher-not-invoked`; for `deploy --rollback` it is the command with
which the operator starts the rollback engine on the node.

| `kind` | where from |
|---|---|
| `attempt.started` | the first event: command, transport, stream path |
| `release.named` | naming of the product release (`bumped` / `tagged` / `current` / `unchanged`) |
| `wave.started`, `wave.finished`, `gate.finished` | gate waves and each gate: id, command, code, duration, `passed` / `failed` / `satisfied` |
| `command.started`, `command.finished` | operator commands outside an engine stage |
| `stage.started`, `stage.finished`, `command.*`, `failure` with `phase: node` | structural records of the node's stage journal: in `--direct` the launcher observation brings them, in `--local` they are read from the same journal by the same cursor |
| `step.started`, `step.finished` with `phase: node` | named engine steps inside a stage (`measureStageOperation`): the step path, the duration, the `outcome` of a finished step (`passed` or `failed`; the terminal prints `✓` or `✗`), `outage` — whether the step ran while the maintenance window held the service stopped. In the stage journal they are `evidence` records with the schema `stage-step/v1`, and a journal reader of another version sees them as a record it knows; the terminal shows only the window's steps |
| `engine.said` with `phase: node` | a sentence the engine printed on the node for whoever watches the release (`recordEngineEvidence`: a supervisor handoff, an undeclared environment), up to 400 characters; the terminal prints it under its stage. In the stage journal it is an `evidence` record whose `said` field holds the sentence; evidence without `said` is for readers of the journal and stays on the node. In `--local` the launcher's own output is the terminal already, so the event is recorded, not printed again |
| `heartbeat` | after 60 s of silence: the operator process is alive, the current stage, how much time has passed and the step that was running (`step`; no field means there was no step) |
| `verdict` | the node's verdict at the moment the operator read it: `outcome`, the operator line (`line`), the stage, the last command and `nodeLagMs` — how long the verdict had been written by then by the node's clock |
| `attempt.finished` | exactly one, last |

Command output does not go into the stream. A gate's output is duplicated into its file beside the stream
(`<stream>.gates/<gate>.log`), and the `gate.finished` of a refused gate carries `failure.output` — the file
and the byte range of the last 16 KiB of that output.

`attempt.finished` is a projection of the `ReleaseCommandResult` by which the outcome is printed, not a
second verdict: `outcome` (`released`, `no-op`, `refused-before-production`, `refused-before-mutation`,
`restored`, `manual-required`, `unknown`), `productionTouched` (`null` when the evidence does not decide),
`stoppedAt` (phase, stage, gate), `release`, `failure` (`code` — `gate-failed` or the leading
kebab code of an engine refusal, for example `supervisor-handoff-refused`), `downtimeMs`,
`nextAction` and `closedBy`. An attempt counts as before mutation when neither a process, nor a switch,
nor migrations or seed have started, and the engine decided that recovery is not needed. An operator that
died before the outcome leaves the stream open; `deploy result --sha … --attempt … --invocation-id …` closes
it with an event from the attempt the node keeps (`closedBy: terminal-result`).

The outcome `refused-before-production` leaves no attempt at the node, so the same `attempt.finished` event
goes into the deployment's observation journal as an operator transition (`payload.operatorOutcome`, section
"Events"); the delivery outcome is the result's `journalRecord` field. The work around the attempt —
catching up previous refusals and delivering this one — is not a stream event and is not written to the
stream.

The release monitor:

```bash
tail -n +1 -F "$EVENTS" | jq -c 'select(.kind | test("started|finished|named|heartbeat|failure"))'
```

`LauncherObservationError` retains typed evidence and a reason. Pre-engine failure returns phase,
exit status and `lla1_<invocation-id>` diagnostic reference; that reference names the durable record
read by the retained observer. Arbitrary runner stderr is never emitted by that reader. A private
`stderr-tail.log` beside the record retains at most 16 KiB, mode 0600, for authorized local diagnosis;
the public record stores only byte count, SHA-256 and whether the stream was complete. A one-second drain limit after child
exit prevents descendants retaining stderr from hiding terminal state. Fingerprints are diagnostic
identity, not a substitute for the application's own authorized detailed logs.

A run the launcher accepted and the engine never admitted is filed by the guardian, because it is the
one process that outlives a runner which never loaded its project. When the launcher ends non-zero —
or dispatch is rejected — and neither an invocation pointer nor an archived attempt of this
invocation exists, the guardian writes an ordinary failed attempt to
`state/runtime/attempts/<sha>-<attempt-id>.json`: stage `sync` (the first one the run did not reach),
`failureKind: launcher-<phase>`, and a `failureDetail` naming the exit code, the diagnostic reference
and where the private tail lies — never the tail itself. It appends the lifecycle event and registers
the observation source, so an observer sees the refusal even on a project's first release. The event
is not appended to a deployment journal the node read further than it reaches (the condition the
engine refuses as `node-observation-journal-regressed`): written there it would carry the journal back
to the node's cursor, hide the regression from `observation-journal-reseal` and lose the new journal's
first records; the attempt is still archived.

A refusal the engine writes with a code (`<code>: …`, two words or more) before it admits a run is not
arbitrary runner stderr. The internal engine runner (`runner/runner.ts`, invoked by
`runReleaseProjectCommand`) leaves the words it threw as `refusal.json`
(`release-launcher-refusal/v1`, at most 4096 characters, mode 0600) in the private launcher record, at
the path the guardian passes as `DEVKIT_RELEASE_LAUNCHER_REFUSAL_FILE`. The guardian reads the code from
the recorded words with the same `refusalCode` that names an attempt's failure in the progress stream,
and only words that begin with one become the terminal evidence's `refusal` (`code` and the sentence); the filed attempt takes the code as `failureKind` and begins its `failureDetail`
with the sentence; the operator prints it as `✗ release: refused before admission: <sentence>` before
the verdict, and `LauncherObservationError` names it as its `reason`. An error without a code — a
schema error, a stack, a file a profile named — stays in the private tail. The
observation identity comes from `release-launcher-context.json`, written at artifact build, since the
guardian must not load the project to learn it; an artifact built without it files the attempt and
emits nothing. The attempt is neither the latest report nor indexed by an invocation pointer: a
refused run may overlap an admitted one, and the caller's verdict stays the launcher's own
(`launcher-failed at <phase>`). A filing that cannot be made is one journald line,
`launcher-pre-admission-record-unavailable`, and never changes the launch's exit.

Engine attempts and verified receipts remain the production authority. A finalization failure after
engine verification reports `finalization-failed` with engine `verified`; no launcher code creates
or rewrites a receipt. Missing engine evidence never becomes success.

Application-owned stop-to-ready is a separate contract documented in
[`application-lifecycle-evidence.md`](application-lifecycle-evidence.md).

## Processing a large node index

The resident reads the same durable observation index and checks every record with the canonical
`IndexRecordSchema`. The check and the canonical encoding go in batches of 16 records, yielding
control to the event loop between them: socket handlers, the loop clock and the stop signal are served
during a full cold read. This is not a cache: every read gets a fresh file descriptor,
checks the regular file/size and validates the new bytes. Unknown keys get the previous notice,
wrong values remain a refusal with the exact record path. The wakeup revision keeps the SHA-256 of the
exact canonical bytes `{records, sequence}`, including recovery without a new sequence.
The `loop-stalled` threshold and the stop watchdog do not change; cooperative work does not prove a
lower frequency of historical stalls, and a particular historical callback without a trace stays unknown.

## Authorization of the GitHub adapter

The shared `boundedGh` for the publication observer and the mirror passes a declared-only environment.
Configuration discovery uses the existing `GH_CONFIG_DIR`, `XDG_CONFIG_HOME`, `HOME`
and Windows `AppData`; the hostname is set by `GH_HOST`. Token overrides — `GH_TOKEN`, `GITHUB_TOKEN`,
`GH_ENTERPRISE_TOKEN`, `GITHUB_ENTERPRISE_TOKEN` — keep gh's own precedence. Credential
files are not copied, tokens do not enter the journal. The system PATH is bounded by the shared engine
resolver. The prompt and the update notifier are off; ambient debug, PATH and unrelated secrets are not
inherited. The SDK default stays declared-only. A 15-second deadline and a combined output budget of
1 MiB apply to all calls. Refusals distinguish timeout and output-budget with the endpoint name; a
successful jobs endpoint may take more than three seconds. Unavailable authorization leaves the authority
unknown and increases the failure backoff; it does not turn into a successful publication.

The variable contract: [GitHub CLI environment](https://cli.github.com/manual/gh_help_environment).

Canonical publication resume preserves the original transition occurrence. Distinct terminal failure causes bind separate transition keys to the durable transition digest, outcome and cause; the earlier failure evidence remains unchanged.

## Release observability metadata (`actor`, `attemptNumber`, `command`, `migrations`, `timing`, auto `workItems`)

Deployment lifecycle events (`release.lifecycle/v1`), verified release events (`release.verified/v4`),
and package publication events/runs (`release.publication/v1`, `PublicationRunSchema`) carry additive,
optional observability fields so downstream dashboards and notifications read measured facts instead of
guessing:

- **`actor` (`ActorSchema`):** discriminated union (`agent | human | ci | unknown`) resolved
  from `--actor`, `DEVKIT_ACTOR`, bounded local `stitchmux whois --local --json` (when
  `STITCHMUX_SESSION` or `STITCHMUX_ADDRESS` is set without an explicit override, failing open to
  `STITCHMUX_*` environment metadata on absence, timeout, or older peers), harness environment
  markers, CI metadata, or interactive TTY state. A model name is never guessed from harness identity
  alone (`model: null` when unknown), and `actor` never enters public git/GitHub/npm release artifacts.
- **`attemptNumber` (`ReleaseAttemptNumberSchema`):** 1-based count of prior failed, rejected,
  abandoned, or superseded invocations for the same target and operation class (`deploy` vs `rollback`
  or `(projectId, registry, packageName)`) since the latest `verified` anchor, computed from the
  journal tail without returning truncated counts.
- **`command` (`'deploy' | 'rollback'`):** propagated into `release.lifecycle/v1` and
  `release.verified/v4` so manual rollbacks remain distinguishable from forward deploys.
- **`migrations` (`ReleaseMigrationsAuditSchema`):** explicit audit verdict (`applied` with exact
  `count` and `names`, verified `none` with `0`, `not-applicable`, or `not-measured`).
- **`timing` (`ReleaseTimingBreakdownSchema`):** separates `deployMs` (node-side deployment,
  activation and verification), `gateMs`, `buildMs`, `publishMs`, and `totalMs` under an explicit
  `scope: 'deploy-only' | 'full-pipeline'`, using single-host measured operator `preLaunchMs` without
  cross-host clock skew or parallel double-counting.
- **Automatic `workItems` (`collectAutoReleaseIntent`):** when no explicit `--release-intent-file` /
  `--work-items` declaration is passed, deployments and library publications fail-open collect closed
  backlog cards between `previousSha` and `sha` (from both the source repository's `backlog/done/`
  and sibling companion backlog repositories linked via `.passport.json`), sealing a V2 intent with
  `provenance.kind: 'auto-collected'`. One release names up to 64 tasks: those another project asked
  for (`requested-by`) come first, then those closed last. The rest is printed by file and answered in
  `omitted` of `collectClosedWorkItems`. Readers take up to 256, so a later version may write more.

All new fields on strict event and run schemas are strictly `.optional()` (never `.default(...)`) so
historical journal records and `verifyNodeSourceEvidence` digests remain unchanged. Because strict
readers refuse unknown keys, upgrade host-installed observation readers and dashboards before upgrading
event producers.
