---
title: Publication readiness and private evidence boundary
description: Distinguish reusable current bytes from private evidence and uncleared immutable history.
type: architecture
status: active
created: 2026-08-30
updated: 2026-12-09 19:54 +04:00
---

# Publication readiness

Publication readiness is a collection of independent verdicts, never one grep over the checkout.
`bun run publication:readiness` (`scripts/publication-readiness-audit.ts`, emitting
`publication-readiness-report/v1`) fingerprints the Git working-tree file set
(`publicationTreeFiles`), packs the single DevKit package (`packages/sdk`), unpacks and scans the
extracted archive bytes against `bun.lock` (`withPublishedDependencyBytes`), and inventories
reachable refs/commits. The report is fail-honest: current source and package archives may be
`ready` while the whole repository remains `not-ready` because reachable Git history, remote release
attachments, licensing or security review is not yet cleared.

The current-tree scanner uses structural rules and synthetic negative controls. It does not carry a
list of private deployments inside the product. Missing paths, unreadable entries and file types
without a declared text scanner are failures; generated package bytes are scanned after extraction,
not inferred from source inclusion rules. A clean result proves only the selected current bytes.
Every selected root is mandatory. An existing empty directory is valid, but a missing selected
path is never treated as an empty collection. The retained documentation tree is scanned as a
whole, with no lifecycle-specific directory exceptions.

Operational originals are evidence, not product documentation. Before any separately authorised
current-tree removal or history rewrite, an operator selects an independently access-controlled
private evidence store outside this repository and records, for every preserved object:

- source repository identity, exact revision and original path;
- SHA-256 of the original bytes;
- destination object identity and a verified read-back SHA-256;
- public replacement path when a generic rationale remains.

That crosswalk and destination must not be imported, symlinked or consulted by build, test, CI,
package install, release or runtime operation. Synthetic examples are new examples and are never
labelled as original evidence. Active task lifecycle has one canonical file; preservation stores
immutable evidence bytes, not a competing writable task.

History/ref rewriting, moving tags, replacing signed artifacts, deleting remote release assets and
changing repository visibility are separate destructive operator decisions. Until every reachable
blob and commit metadata plus every exposed release attachment is inventoried and cleared, the
repository verdict remains `not-ready`, even when current source and packages are green. Secret
scanning, licensing and security review remain separate gates and cannot be inferred from privacy
pattern matching.
