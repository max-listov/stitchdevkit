---
title: Waiting for a task's published result
description: Immutable implementation identity, package-specific build evidence and a portable resolver of the full publication journal.
type: architecture
status: active
created: 2026-10-01 17:43 +07:00
updated: 2026-12-30 15:41 +04:00
---

A consumer can declare that it waits for a result at handoff, when the future version
is still unknown. One `readReleaseRequirements` from
`stitchdevkit/quality/requirements` reads both modes. Exact mode keeps
the former JSON shape `{task, project, registry, package, version}` and the exact
version comparison. Task-result mode uses the immutable identity of the accepted implementation:

```yaml
depends-on: example/library:2026-10-01-argument-limits.md
release-requirements:
  - task: example/library:2026-10-01-argument-limits.md
    project: library
    registry: npm
    package: '@example/library'
    requires: task-result
    result:
      task: {kind: work-item, id: 83e5f468-d61d-4e72-8039-cbaab1c60860}
      implementationId: 80ae9a20-0a74-4baf-984f-cec97c0aa064
    after: 1.0.0
```

`task` must be the exact declared task edge. When the task has an `id`,
`kind: work-item` with that `id` is used; a UUID a task had before still counts. Otherwise `kind: task-address` with `address` equal to
the stage-free `task`. The identity does not change when the file moves between stages.
`implementationId` is issued once for one agreed iteration at handoff
and is accepted by the owner of the implementation. It is kept across retry/delivery/restart.
A reopen, a change of the agreed result or a repeated implementation gets a new
UUID: an old receipt does not confirm a new iteration. An unknown identity is first
agreed with the owner; no future release number is assigned for it.

`after` is an optional measured baseline version, not a desired release number. If
the baseline version is unknown, the field is absent. With a baseline the resolver requires
a greater SemVer precedence, prerelease included; build metadata does not change precedence.
In task-result mode the `version` field is forbidden. Several packages are declared as separate
requirements, even when the implementation identity is shared. The parser supports YAML
block/flow and keeps the former strict errors and positions.

The publisher API is in `stitchdevkit/release/artifacts`. It and the Quality API
are supplied by one `stitchdevkit` installation: the shared strict schemas, proof verifier and resolver all belong to
`stitchdevkit/quality/requirements`. No second package pin or peer range is needed.
The portable resolver uses the internal pure `canonical-json-web` module; the standalone
`release-requirements` parser keeps a narrow graph without the operational engine. The core journal carries an optional opaque private
mapping; the task-result API validates it before writing and reading. A missing field
creates no default and does not change old publication fingerprints or JSON shapes.

The publisher performs the following order in its existing private orchestration:

1. Record the accepted identity, the full `acceptedSourceSha`, the measured `acceptedAt`
   and the expected shipping members with SHA-256. These bytes are the evidence of
   the accepted result, not a list of files from the commit ancestry.
2. Build one package archive with the regular package builder. Call
   `freezeTaskResultPackageBuild({run, archivePath, accepted, gates})`: the API reads
   the package metadata from the tarball, checks the shipping members and runs the required
   gates on the same archive. A gate receives `{archivePath, artifactDigest}` and throws
   an error on refusal. The API itself creates the byte-bound gate receipt and the immutable build digest.
3. Before publication, record the frozen composition through
   `appendTaskResultBuildEvidence({root, run, transition, builds})`, using the
   declared `running` build stage. Keep the returned `eventId`.
4. After a separately authorized publication, the regular observer records the terminal
   `verified` publication event into the same journal. Keep its `eventId`.
5. Call `observeTaskResultPublication` with these two immutable journal pointers
   and the installed registry authority observer. The API verifies the frozen chain,
   reads the real registry bytes and adds an idempotent mapping to the publication.

```ts
import {
  observeTaskResultPublication,
  readTaskResultPublicationPage,
} from 'stitchdevkit/release/artifacts';
import { resolveReleaseRequirements } from 'stitchdevkit/quality/requirements';

const verification = await observeTaskResultPublication({
  root: publisherJournalRoot,
  buildEventId: frozenEvent.eventId,
  publicationEventId: terminalEvent.eventId,
  registryObserver: installedRegistryObserver,
});

const resolution = await resolveReleaseRequirements({
  requirements: parsedRequirements,
  readPage: ({cursor, limit}) => readTaskResultPublicationPage({
    root: publisherJournalRoot, cursor, limit,
  }),
});
```

The registry observer answers `published` only on authority metadata and returns
a receipt plus an HTTP(S) archive URL. The receipt contains registry/package/version,
the full source SHA, the archive SHA-256, the authority/receipt ID and the measured publish/observe
timestamps. The library itself downloads the archive with a deadline, a byte bound and at most five HTTP(S)
redirects, and then compares the
SHA-256 with the frozen build and the receipt. `absent` and `unavailable` are different answers.
A local `file:` URL, a short SHA, another package/source/version, changed bytes
or an incomplete chain give no verified proof. The registry authority is a trusted
boundary: a schema and a content digest do not authenticate arbitrary JSON. A remote
consumer reads the journal through an already installed authenticated owner transport;
it does not accept `published: true` from an unverified file or a user string.

The frozen composition exists in the same publication journal. A new accepted result cannot be
slipped retroactively into an already released package: the publication proof refers
to a durable build event recorded before the registry publication, and to a terminal verified
publication event of the same invocation/package/source SHA. The reader verifies both
references, the frozen digest, the gate binding and the registry receipt. A check that a commit is in
the ancestry, a closed done file, a changelog, a tag or simply a newer version does not replace such a
chain. An excluded/reverted shipping file refuses before the gates.

The signed filesystem origin uses `verifyPublishedOriginTaskResults({builds,
buildEventId, publicationEventId, originRoot, publicKeyPem})`. The verifier independently
reads the version-pinned manifest through the origin trust key, verifies the signed suite,
the exact registry/package/version/source and the real package object bytes. The receipt
has a separate schema `task-result-origin-receipt/v1`, `releaseDigest`, `suiteDigest`,
`producerKeyId` and `url: release-origin:sha256:<releaseDigest>` — an immutable content
address, not an HTTP transport. Local staging and an archive without a published manifest
give no proof; the HTTP verifier does not accept an origin receipt. Both paths return
one publication proof, read by the existing portable resolver.

The canonical producer keeps the accepted identities and the expected shipping digests in the private
candidate note `refs/notes/devkit/task-results`. The note is not part of the package,
the source archive or the public mirror. At the `tagged` transition the full composition is pinned
in the existing digest-chained transaction state; frozen builds carry the same optional
`ownerCompositionDigest`. Before version publication, the immutability of the note,
the preservation of build proofs and all the coordinates of the child package runs are checked. A removed note,
a changed implementation or package set, a damaged record and a frozen build lost
after retention are refused before publication. A new attempt after the retention of earlier
attempts is allowed; a legacy attempt without a composition seal cannot prove the absence of
obligations over a truncated history. A new note after `tagged` requires a new attempt,
not a continuation of the already pinned composition.

After the native package build, the required package contract gate reads this same archive.
Publish remains an ordinary origin transaction. Then the producer creates a terminal package
event in the same journal, independently verifies the published bytes and calls
`appendTaskResultPublicationEvidence`. The child invocation is determined by the suite invocation
and the package name; a repeat does not add a second result mapping. The private result identity
is matched with the shipping members before publication, without rewriting the package bytes.

A repeated observation/delivery returns the same journal cursor: the stable mapping
identity does not include the new time of the repeated observation. After a restart the publisher
repeats the API over the immutable event pointers. Old releases without mappings are available to
exact mode; task-result stays `waiting: task-result-mapping-absent`.

The resolver is transport-independent and walks all bounded pages until `complete`.
`nextCursor` by itself does not mean that a next page exists. It keeps a
bounded set of decisions per requirement, not the whole journal. A page/timeout budget,
a repeated cursor, a malformed link, an unsupported schema, a missing/corrupt/expired history
give a typed `unavailable`, not the absence of a publication. Defaults: 500 records
per page, at most 10 000 pages, 30 seconds and 8 MiB per decoded page. A native archive
is limited to 64 MiB, a single member to 16 MiB; a registry download to 15 seconds.
Smaller budgets and an AbortSignal can be set. The parser and the resolver are checked by a browser bundle without Bun, Node and a filesystem. The browser
resolver uses the standard WebCrypto, URL, TextEncoder and AbortSignal.

`verifyTaskResultProof` in `stitchdevkit/quality/requirements` is one structural/content-digest check
for the native publisher and the portable resolver. It accepts a sync or an async SHA-256
function. The package's native digest (`canonicalDigest` from `stitchdevkit`) and the browser `stitchdevkit/canonical-json-web`
use the single pure canonical serialization (`canonicalJson` from `stitchdevkit`). The build digest, the generic
artifact binding and the publication digest are checked, including the shipping member digests, the gates,
the registry receipt and the immutable event pointers. A changed field without the corresponding
whole chain of digests gives `unavailable: incomplete-link`, even if the strict
schema accepted its shape. The authenticated transport remains the trust boundary:
the integrity of a content digest does not by itself prove the authority of a signature.

Private task addresses and the mapping are only in the private observer journal.
`freezeTaskResultPackageBuild` and the observer do not rewrite the archive, the package metadata,
the public source or CI artifacts. The public gate receipt contains a generic artifact
identity; the private result identity is matched with it by the local publisher.
Several packages receive independent byte-bound proofs and registry receipts.

## Answered by the release history

A machine that keeps a [release history](./release-history.md) answers without a publisher journal:

```bash
devkit task published                  # every open task of the project that names a publication
devkit task published use-the-library  # one task, a closed one too
```

It exits with 1 while something is not published or nobody knows. The history has the publications of this machine
and of the machines it takes releases from.

| Answer | When |
|---|---|
| `published` | the history has the version, or a version that says it carries the task |
| `not-published` | the version is newer than all the history has, or it should have come out while the history was complete; no version says it carries the task |
| `unknown` | the history has never heard of the package, or the version may have come out before the history was complete (`completeSince`) |

A program asks the same of any `release-history/v1`, its own or that of another machine:

```ts
import {
  impliedReleaseRequirements,
  publicationStateOf,
  readKnownPublications,
  resolveReleaseRequirementsInHistory,
} from 'stitchdevkit/quality/requirements';
import { readReleaseHistoryPage } from 'stitchdevkit/release/read-only';

const read = (question) => readReleaseHistoryPage(client, question);
const { results } = await resolveReleaseRequirementsInHistory({ requirements: card.releaseRequirements, read });
const states = results.map(publicationStateOf); // what `taskWaits` asks of `publicationOf`
```

- A requirement of `requires: task-result` needs the proofs of the publisher journal. The history has none, so it
  answers `task-result-mapping-absent`.
- `impliedReleaseRequirements({ project, declared, dependencies, known })` gives the requirements nobody wrote: a task
  that depends on a task of another project waits for the version that carries it. `known` is what
  `readKnownPublications(read)` answered. It leaves out projects whose publications never name their tasks,
  dependencies closed before the first that did, those of the category `ops` or `research`, and those with a
  requirement of their own.
