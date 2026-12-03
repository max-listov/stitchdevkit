---
title: Library publication primitive
description: One declaration of tags, packages, proofs, signer and order, and the shared stages that publish a library from it.
type: architecture
status: active
created: 2026-12-03
updated: 2026-12-03 12:26 +08:00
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
| Packages and tags | `tags` | one or more tags; each a prefix and one or more packages, each package at the release version or at the version of its own manifest |
| Proofs | `proofs` | a non-empty list: `node-receipt` (a check the node runs and remembers for the exact tree) and `workflow-run` (a run on the exact candidate commit, started by a stage or by the push of the candidate branch) |
| Signer | `assets.signer` | `node-key` (the node signs), `workflow-secret` (a workflow signs with a forge secret), `none` |
| Where assets are built | `assets.builtOn` | `node` (a stage of the library builds them after the push) or `workflow` |
| npm trigger | `npm` | `dispatch` of a workflow on each tag, with inputs, or `tag-push` |
| GitHub Release order | `githubRelease` | `draft-first`, opened by the `publish-release` stage after `verify`, or by the workflow when its run ends (before `verify`); `npm-first`, created public by the workflow after npm. Assets the node builds are always draft-first |
| `latest` | `tags[].latest` | whether that tag's public release becomes the repository's latest |
| Candidate branch | `candidate.branchPrefix` | `<prefix><version>-<sha12>`; `release-candidate/` when absent |
| Stages after the release | `after` | a stage run in the library's stage process, or a command; either may be optional |

The types refuse what cannot be released: no proof, a tag without a package, unsigned assets with a
check under a pinned key, signed assets without one, a node signing with a workflow secret, dispatch
inputs on a tag push, an opener for a release created public. `libraryDeclarationRefusal` gives the
same answers to a declaration that reaches the primitive without the types, and refuses before any
proof what the types cannot see: two tags of one prefix (`library-tag-repeated`), more than one tag
that becomes the latest release (`library-latest-repeated`), a package name npm would refuse
(`library-package-name-invalid`), assets the node builds created public after npm
(`library-order-unsupported`), a library stage named like one of the primitive's
(`library-stage-reserved`) and two stages of one name (`library-stage-repeated`).

## The stages

`libraryStagePlan` derives the order from the declaration:

1. `candidate` — the working tree as a commit object on HEAD, pushed as the candidate branch.
2. the start of every `workflow-run` proof that names one;
3. every `node-receipt` proof;
4. the wait for every `workflow-run` proof;
5. `commit`, `tag`, `push` — the candidate adopted, every tag of the run made after every proof is asked
   again, and the branch and all tags pushed in one atomic push;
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
tag of the release. `runLibraryRelease` runs the whole list through `conductPublication`.

Refusals keep the codes DevKit's release always had: `release-candidate-moved`, `release-gates-stale`,
`release-gates-red`, `release-ci-red`, `release-ci-evidence-missing`, `release-tag-stale`,
`release-tag-moved`, `release-assets-diverged`, `release-draft-missing`, `release-npm-unverified`.
`publishProductVersion` refuses a tag that no longer names the commit with `product-version-tag-moved`
before anything leaves.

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

A run that a pushed tag starts is found by the commit and by the tag as its head branch, because the
same workflow may also run for a branch push of the same commit. A workflow artifact is taken from
the run of the tag when the npm workflow built it, and from the run of the candidate branch when
another workflow did.
