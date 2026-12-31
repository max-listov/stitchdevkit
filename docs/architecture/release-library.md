---
title: Library publication primitive
description: One declaration of tags, packages, proofs, signer and order, and the shared stages that publish a library from it.
type: architecture
status: active
created: 2026-12-03
updated: 2027-01-01 02:51 +04:00
---

# Library publication primitive

`stitchdevkit/release/library` publishes a library — one or more npm packages, a GitHub Release, the
tags that name them — from a declaration. The stages every library shares are the primitive's; a
library declares its packages, tags, proofs, signer and order, and keeps only its own stages. DevKit
releases itself on it (`scripts/release/devkit.ts`, [release-suite.md](release-suite.md)).

## The declaration

`LibraryReleaseDeclaration` (`packages/sdk/release/src/library/contract.ts`) holds:

| Axis | Field | Forms |
|---|---|---|
| Packages and tags | `tags` | one or more tags; each a prefix and one or more packages, each package at the release version or at the version of its own manifest, with optional per-package `source` (`TrustedNpmSourceOverride` or resolver callback) for independently versioned packages reused from an earlier tag |
| Proofs | `proofs` | a non-empty list: `node-receipt` (a check the node runs and remembers for the exact tree) and `workflow-run` (a run on the exact candidate commit, started by a stage or by the push of the candidate branch; push-triggered proofs default to `event: 'push'` on the candidate branch, support optional `event`, total `watchTimeoutMs`, and `retryWaitMs` for `run_attempt > 1` auto-retries after a retryable attempt 1 failure) |
| Signer | `assets.signer` | `node-key` (the node signs), `workflow-secret` (a workflow signs with a forge secret), `none` |
| Where assets are built | `assets.builtOn` | `node` (a stage of the library builds them after the push) or `workflow` (`workflow-artifact` downloads only a completed `conclusion: 'success'` run matching its required trigger `event` and head branch; when `workflow` names a declared `workflow-run` proof and `event` is omitted, it inherits that proof's event) |
| npm trigger | `npm` | `dispatch` of a workflow on each tag, with inputs, or `tag-push`; either accepts optional `watchTimeoutMs` (default 90 minutes) |
| GitHub Release order | `githubRelease` | `draft-first`, opened by the `publish-release` stage after `verify`, or by the workflow when its run ends (before `verify`); `npm-first`, created public by the workflow after npm. Assets the node builds are always draft-first |
| GitHub Release title | `releaseTitle` | optional `(tag: ResolvedLibraryTag) => string` (for example `StitchDevKit v1.2.3`); defaults to `tag.name`. Validated in `github-release` as non-empty, single-line and without a duplicated package prefix (`release-title-invalid`) |
| `latest` | `tags[].latest` | whether that tag's public release becomes the repository's latest |
| Candidate branch | `candidate.branchPrefix` | `<prefix><version>-<sha12>`; `release-candidate/` when absent |
| Push timeout | `pushTimeoutMs` | timeout for `git push` in `candidate` and `push` stages in milliseconds (default 300 s, bounded by `86_400_000` ms) |
| Stages after the release | `after` | a stage run in the library's stage process, or a command; either may be optional |

The types refuse what cannot be released: no proof, a tag without a package, unsigned assets with a
check under a pinned key, signed assets without one, a node signing with a workflow secret, dispatch
inputs on a tag push, an opener for a release created public. `libraryDeclarationRefusal` gives the
same answers to a declaration that reaches the primitive without the types, and refuses before any
proof what the types cannot see: an invalid GitHub `owner/repo` slug (`library-repository-invalid`),
two tags of one prefix (`library-tag-repeated`), more than one tag that becomes the latest release
(`library-latest-repeated`), a package name npm would refuse (`library-package-name-invalid`),
assets the node builds created public after npm (`library-order-unsupported`), out-of-range timeouts
(`library-timeout-invalid`), blank or padded event names (`library-event-invalid`), a library stage
named like one of the primitive's (`library-stage-reserved`) and two stages of one name
(`library-stage-repeated`).

## The stages

`libraryStagePlan` derives the order from the declaration:

1. `candidate` — the working tree as a commit object on HEAD, pushed as the candidate branch (when
   the candidate is already committed and every declared release tag already resolves to that exact
   commit both locally and on `origin`, the push of the deleted candidate branch is skipped so
   post-push retries do not dispatch a duplicate candidate workflow run).
2. the start of every `workflow-run` proof that names one;
3. every `node-receipt` proof;
4. the wait for every `workflow-run` proof;
5. `commit`, `tag`, `push` — the candidate adopted, every tag of the run made after every proof is asked
   again, and the branch and all tags pushed in one atomic push. No tag is made while the common list of an open
   batch of the repository holds the release ([task-cards.md](./task-cards.md#a-release-waits-for-the-list));
6. the library's assets stage, when the node builds them;
7. `github-release` (the draft of node-built assets), `npm`, `verify`, and `publish-release` for a
   draft the stage opens;
8. the `after` stages.

Each stage runs as its own process, `bun <stageEntry> <stage> <version>`, and `runLibraryStage` runs it
there. `runLibraryRelease` prepares the candidate commit once before opening the publication journal and
passes `--candidate <sha>` to the checkout and proof stages (`candidate`, `workflow-start`,
`workflow-settle`, `commit`, `tag`, `push`) so every stage verifies it is still operating on that exact
commit; any drift refuses with `release-candidate-moved` before pushing or tagging. Before every stage
after `push` (assets, `github-release`, `npm`, `verify`, `publish-release` and `after` stages), both
`runLibraryRelease` and `runLibraryStage` verify `git rev-parse HEAD` against every release tag commit
(`refs/tags/<tag>^{commit}`) — refusing with `release-candidate-moved` naming both SHAs when HEAD has
moved — so assembly, signing and standalone single-stage re-runs cannot operate on a different commit.
A stage that acts on a tag (`github-release`, `npm`, `verify`, `publish-release`) runs once for every
tag of the release. `runLibraryRelease` runs the whole list through `conductPublication`. Before the
first stage starts, both `runLibraryRelease` and `conductPublication` (when `repositoryRoot` is set)
verify `publication.identity.projectId` against the checkout's committed `.passport.json` (or, for a
public source without its own passport, a sibling paired checkout declaring `source.repositoryId`),
refusing drift fail-closed while allowing isolated passport-free public checkouts.

Refusals keep the codes DevKit's release always had: `release-candidate-moved`, `release-origin-mismatch`,
`publication-project-id-mismatch`, `publication-project-id-companion-conflict`,
`publication-project-id-source-unavailable`, `publication-passport-invalid`,
`publication-passport-project-invalid`,
`release-gates-stale`, `release-gates-red`, `release-ci-red`, `release-ci-watch-failed`,
`release-ci-evidence-missing`, `release-tag-stale`, `release-tag-moved`, `release-assets-diverged`,
`release-title-invalid`, `release-draft-missing`, `release-still-draft`, `release-npm-run-missing`,
`release-npm-unverified`, `release-npm-source-invalid`, `library-release-notes-invalid`, plus
`library-repository-invalid`, `library-release-title-invalid`, `library-package-source-invalid`,
`library-timeout-invalid` and `library-event-invalid` on declarations.
When `githubRelease` is published or activated by the npm workflow (`order: 'npm-first'` or
`order: 'draft-first'` with `openedBy: 'workflow'`), `npm` checks `releaseOnGithub` before taking its
idempotent early return when npm already holds every package of the tag: if the release is already
public (`draft: false`), it returns immediately; if the release is still missing or a draft, it waits
for `trigger.workflow` to finish green without re-dispatching and then re-reads `releaseOnGithub`,
refusing with `release-draft-missing` or `release-still-draft` if the workflow still did not publish
the release. Likewise, if the npm workflow fails after npm already accepted the package versions,
`npm` suppresses the workflow error into archive visibility polling only when a workflow-published
GitHub Release is already public.
Both `candidate` and `push` verify every `git remote get-url --push --all origin` target against
`declaration.forge.repository` (accepting only `https:` and `ssh:` GitHub URLs on standard ports,
redacting credentials, query strings and fragments in refusals) before issuing a network `git push`.
`publishProductVersion` refuses invalid timeouts with `product-version-push-timeout-invalid`,
reports timed-out git commands with `product-version-git-timeout`, and refuses a tag that no longer
names the commit with `product-version-tag-moved` before anything leaves.

## Decision: one journal record per run

A run that publishes several tags and packages is one publication in the node's journal, under the
declaration's `journal` identity and named by its first tag. The other tags and packages are carried by
the stages, which run once per tag. A record per tag would split one candidate, one proof and one push —
facts that are true of the run, not of a tag — across records that can disagree, and a reader of the
release page would have to join them back. DevKit, with one tag, keeps the identity and the record it
always had.

## Decision: the `workflow-secret` form

When a workflow signs, the node never holds the key. The workflow builds the assets and signs them with
the forge secret the declaration names; the node's part is to check: `verify` downloads the release as
an outsider gets it and runs the library's check under its pinned public key before npm's archives are
compared. So `WorkflowSignedAssets` requires `verify`, the secret is a name and never a value, and the
primitive has no stage that signs for it. The signature's object (checksums, a manifest) is the
library's own; the primitive only requires that its check throws when the assets do not verify.

A run that a pushed tag or candidate branch starts is found by querying GitHub Actions REST API with
`head_sha` (plus `event` and `branch` when declared) and enforcing strict client-side matching on
commit, trigger `event` (`push` by default when no `start` stage dispatches it, enforced fail-closed)
and head branch, so a `pull_request`, `workflow_dispatch`, `schedule` or missing-event run on the
same SHA cannot satisfy a push proof. When `total_count` grows mid-pagination as new runs appear,
`findWorkflowRun` restarts from page 1 within a bounded retry limit before refusing fail-closed on
genuine truncation; when `conclusion` is omitted and the `head_sha` query returns no match, one
single-page fallback (`page=1` without `head_sha`) checks newly dispatched in-progress runs without
scanning repository history. A workflow artifact is taken only from a completed
`conclusion: 'success'` run matching the commit, head branch (the tag when the npm workflow built
it, the candidate branch when another workflow did) and trigger `event` (inheriting the matching
`workflow-run` proof's trigger event when built by a proof workflow, or `npm.kind` when built by the
npm workflow). When a `workflow-run` proof sets `retryWaitMs`, its settle stage waits after a
retryable attempt 1 failure (`failure`, `timed_out`, `startup_failure`) for `run_attempt > 1` on the
same run id and re-watches the rerun within the total `watchTimeoutMs` budget; non-settled watch
failures, manual cancellations (`cancelled`) and attempt 2+ failures fail immediately without
sleeping. `watchWorkflowRun`, `readWorkflowRun`, `findWorkflowRun`, and idempotent forge-stage `gh` calls
(`captureIdempotentGh` / `releaseGhAnswer` in `library/forge-stages.ts`: release listing,
`gh release download --clobber`, `gh run download` into per-attempt directories, and
`gh release edit --draft=false`) share one retry loop (`transports/gh-idempotent.ts`,
`askIdempotentGh`: default 3 attempts, 1 s linear backoff) retrying transient HTTP (`429`, `5xx`),
single-query timeout, and status-less Go/`gh` network transport errors (`i/o timeout`,
`TLS handshake timeout`, `connection reset by peer`, `EOF`, temporary DNS/dial errors) within their
attempt and watch budgets, while failing closed immediately on non-retryable HTTP statuses,
CLI/authentication errors, TLS certificate errors, `no such host`, and non-idempotent creation calls
(`gh release create`, `gh workflow run`).

While watching external forge or registry progress, `watchWorkflowRun`, `requireGreenWorkflowRun`,
`npmStage`, `waitForAcceptedRegistryArchives`, and `verifyStage` publish live `kind: 'wait'`
records into the node's shared `run-progress/.waits/` store (taking no queue place). Workflow
watches poll `/actions/runs/<runId>/jobs?per_page=100&filter=latest` fail-open whenever
observation is active, updating per-job steps (`completedJobs`/`totalJobs`, active running job,
and exact failing job name on red conclusions) and closing cleanly as `passed`, `failed`,
`expired` (on watch/visibility deadline), or `aborted` (on caller cancellation). `devkit queue`
renders active top-level waits alongside queue holders and waiters without counting them against
`places`, and `readNodeRunProgress()` exposes them to monitoring and session observers.

`conductPublication` records each completed intermediate stage with its measured `durationMs` under
`state: 'running'` and `transitionKey: 'stage-completed'`, keeping the four-state journal vocabulary
(`running | verified | failed | superseded`). `readPublicationRuns` folds the latest measured duration
per stage, computes `durationMs` and `timing` (`scope: 'full-pipeline'`) only when every stage in the
completed prefix is measured, and counts unique stages in `describePublicationRun`. `runLibraryRelease`
captures committed `releaseContent` (scoping multi-unit repositories to the release tags and refusing
missing/invalid notes on declared units before stage 1), sets `publication.releaseUrl` as soon as the
stage that opens the public GitHub Release finishes, resolves `actor` and `attemptNumber`, and
fail-open collects closed `workItems` since the preceding tag when no explicit `releaseIntent` is
supplied.

## Public changelog and GitHub Release notes

`stitchdevkit/release/library` builds GitHub Release bodies directly from a repository's validated
`CHANGELOG.md` through `buildLibraryReleaseNotes`, `validatePublicChangelogFile`,
`assertChangelogRelativeLinksExist`, and `defaultLinkBaseDir` (`packages/sdk/release/src/library/release-notes.ts`):

- **Single source of truth:** `buildLibraryReleaseNotes` validates the target `## <version>` section
  fail-closed against the Keep a Changelog 2.0.0 standard (`packages/sdk/release/src/release/public-changelog.ts`,
  [product-release.md](product-release.md)) and refuses with `library-release-notes-invalid` rather than
  accepting a one-line string replacement for `CHANGELOG.md`.
- **Relative links verified and rewritten:** relative markdown links (`./...`, `../...`, bare `docs/...`)
  outside fenced code blocks and inline code spans resolve against `linkBaseDir ?? defaultLinkBaseDir(changelogPath)`
  (for example `packages/sdk` for `packages/sdk/CHANGELOG.md`), refuse root-relative `/...` paths, `..`
  escapes and missing targets (with an optional `exists` seam for Git commit-tree checks), and rewrite to
  immutable `https://github.com/<owner>/<repo>/blob/<tag>/<path>` URLs preserving `#anchor` fragments and
  backticked link labels.
- **Release appendices and size bound:** `buildLibraryReleaseNotes` optionally appends `### Install`
  (`installBlock`), `### Signed Assets` (`SignedAssetsReleaseBlock` with `keyId`, asset digests/details and
  optional `verifyCommand`), `footerLines`, and `**Full Changelog:** .../compare/<previousTag>...<tag>`
  (auto-derived from the tag prefix and `previousVersion` unless `previousTag: null`). Bodies exceeding
  GitHub's 125,000-byte limit (`GITHUB_RELEASE_MAX_BODY_BYTES`) fall back to a concise summary and link to
  `https://github.com/<owner>/<repo>/blob/<tag>/<changelogPath>`.
- **Extensible rules:** both `validatePublicChangelogFile` and `buildLibraryReleaseNotes` accept sync or
  async `extraRules` over `PublicChangelogRuleContext` (`sections` with per-subsection `.items`,
  `relativeLinks`, `hasBreaking`, `breakingMarkers`), allowing a library to enforce repository-specific
  breaking-change or migration-guide invariants without maintaining a second markdown parser.
