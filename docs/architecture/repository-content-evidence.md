---
title: Repository content observations
description: Versioned quality declarations and bounded read-only receipts for explicitly classified checkout content.
type: architecture
status: active
created: 2026-08-30
updated: 2026-12-04 20:38 +08:00
---

# Repository content observations

A repository states itself in `.passport.json`: its identity, its layout and its rules. This
is a repository's own declaration, not a runtime manifest, dependency manifest or project
membership registry. Repository identity stays stable across checkout moves. The caller supplies
logical repository IDs to check uniqueness; multiple checkout paths do not establish multiple
repositories. Product membership is never inferred or stored here.

Package-only Bun recipe:

```ts
import {
  inspectRepositoryContent,
  verifyRepositoryContentReceipt,
} from 'stitchdevkit/quality/policy';
import { PassportSchema } from 'stitchdevkit/quality/passport';

const declaration = PassportSchema.parse({
  schemaVersion: 1,
  identity: {
    repositoryId: 'example-library',
    policy: 'public-source',
  },
  layout: {
    documentationRoots: {
      values: ['docs'],
      reason: 'this receipt intentionally pins the default documentation scope',
    },
    backlogRoots: [],
    surfaces: [
      { path: 'src', classification: 'deliverable' },
      { path: 'docs', classification: 'deliverable' },
      { path: 'package.json', classification: 'deliverable' },
      { path: '.passport.json', classification: 'deliverable' },
    ],
  },
});
const input = {
  root: './checkout',
  declaration,
  registeredRepositoryIds: ['example-library'],
  budget: { bytes: 128 * 1024 * 1024 },
};
const receipt = await inspectRepositoryContent(input);
await verifyRepositoryContentReceipt(input, receipt);
```

The caller loads its actual declaration and supplies the inspected checkout; the example does
not certify a policy on disk. `inputRevision` is a caller label, not a verified Git revision.
`inputDigest` binds relative paths, kinds, modes, bytes, the full parsed quality declaration and
validator package version. mtime is not content identity. A second inventory detects observed
concurrent changes. Store receipts outside inspected inputs to avoid self-referential digests.

## Policies and bounds

`own-private` permits source and internal work together. A declaration with a `source` pair is
derived as `private-workspace`, uses that policy and needs no remote. A declaration without the
pair is derived as `source`. `public-source` and `client-source` reject `internal` surfaces;
neither names a companion repository. A client source passport omits `identity.policy` (the
`client-source` classification lives only in the paired private workspace's `source.policy`), so
callers inspecting a client source pass `policy: 'client-source'` explicitly to
`repositoryContentFromPassport` or `inspectRepositoryContent`; `policyDigest` binds that supplied
policy whenever the passport declares none, and conflicting caller overrides are refused. Public
technical docs can remain `deliverable`. The most
specific path classifies descendants. Unclassified paths require review (`unknown`). This does
not classify arbitrary prose, discover all secrets or prove self-declared classifications truthful.

Identity, documentation, content boundary, build independence, publication/history and backup
have separate `conforms` / `violation` / `unknown` observations. Findings name relative paths,
not contents. Valid JSON alone proves none of them.

The scanner invokes no Git, shell, installer or build. What is outside its scope is what is not the
repository's own content, and almost all of it is recognised by evidence rather than by name:

| Skipped | Evidence | Kind |
|---|---|---|
| `.git` at the root | the name, at the root only | the repository's own machinery |
| `node_modules`, any depth | the name | the machine's copy of other people's packages |
| `target` | a sibling `Cargo.toml` | cargo build output |
| `.pio` | a sibling `platformio.ini` | PlatformIO build output |
| `.esphome` | a sibling YAML declaring a top-level `esphome:` key | ESPHome build output |
| any directory holding `pyvenv.cfg` | the marker the interpreter writes | a Python virtual environment |
| any directory below the root holding its own `.git` | that `.git` | another repository's checkout |

The name alone decides only for `node_modules`, which no repository uses for its own content. Every
other rule needs its evidence, because `target`, `.pio`, `env` and `.esphome` are all words a
repository may legitimately use: a `target` with no `Cargo.toml` beside it is somebody's source
directory and is walked like one. A virtual environment is the case that cannot be named at all —
`.venv`, `venv`, `env` and a bare project name are all in use for it — which is why the marker
inside the directory is what answers.

Everything else a checkout holds is walked, generated files included, so a bounded clean checkout
still measures fewer bytes and answers faster. Measured at one consumer's working tree, without
`node_modules` or `.git`: 163,183 entries and 9.1 GB, over the ceiling — so no inspection of it was
ever complete, and its content boundary and documentation stayed `unknown`. Of that, 81,611 entries
were five virtual environments, about 21,000 nested clones, about 18,500 PlatformIO output across
thirteen firmware directories and about 14,000 ESPHome output. 16,252 entries remained.

That boundary is a property of the validator and not of the repository: an exclusion a repository
could declare is one it could hide behind, and a complete inspection would then mean "complete
except for what I chose not to show you". Measured before it existed, on a working tree with
dependencies installed: eight symlink findings, all inside `node_modules/.bin`; the entry budget
spent before the walk reached `docs`; a `violation` on a repository whose own content was never
looked at. The same repository was green with its dependencies removed, so the observation was
reporting whether an install had run. Nested symlinks and special files are refused. Linux traversal anchors to descriptors;
macOS uses no-follow opens and identity-checked directory chains. The trusted checkout root is
canonicalized. This is not an atomic snapshot or a sandbox against a malicious concurrent writer.

The default inspection budget is 10,000 entries, 64 MiB bytes, 48 directory levels, 10 seconds and
256 findings. A caller may lower or raise `entries`, `bytes` and `milliseconds` for the checkout it
owns, up to hard ceilings of 100,000 entries, 1 GiB and 60 seconds. Depth and finding count remain
validator-owned so a caller cannot broaden traversal semantics or response size. Values outside
the ceilings are refused before traversal. The scanner still uses one 64 KiB read buffer, so the
byte count may overshoot its limit by at most one buffer; a larger budget changes total work, not
working-memory shape. Entry and byte counters and the deadline are shared by the first inventory
and its confirmation: a complete inspection reads the checkout twice within one budget. The
receipt's entries and bytes describe the checkout once, not the total I/O. Backlog patterns are
resolved from this inventory without an additional filesystem traversal. An unreadable checkout
returns incomplete evidence for either literal or patterned roots; an unmatched pattern on a
completely read checkout produces a missing-root finding.

Every receipt records all five effective limits and includes them in both content identity and
receipt identity. Verification reruns with the caller's current budget and rejects a receipt if
the limits differ. A receipt with no `limits` block is one written before the field existed,
not one taken without bounds; it still parses, so stored evidence stays readable, and it cannot
verify as an equivalent current receipt because the recomputed identity names the limits. A wider
budget buys a longer walk and nothing else: the symlinks, unclassified paths and boundary
violations found under the default are found again under the larger one, and what the walk could
not read stays incomplete at any ceiling.
A hung mount is not interruptible by this API. Missing/unreadable inputs and unsupported platforms
are incomplete; verification refuses incomplete receipts. Native platform acceptance must be run
on that platform; portable source is not native execution evidence.

## Independent operation evidence

Trusted callers may supply evidence for `repository.build-independence/v1`,
`repository.publication-history/v1` and `repository.backup/v1`. Each record names repository ID,
exact input digest, status, reason, scope, validator version, observation timestamp and expiry.
The reader executes none of these operations. Unknown operations and shell fields are rejected;
expired, future, duplicate or mismatched evidence remains unknown.

The input digest an attestation names folds in the validator version, the entry list and the
effective limits, so evidence gathered beside one walk does not carry to a walk made under a
different budget — the bytes may be identical, the run was not. A caller that adopts a budget
collects its attestations once more under it; until then the observation reads `unknown`, which is
the direction a mistake here has to fall.

An isolated-build validator can report a violation for sibling-checkout coupling. An incomplete
history assessment reports unknown, not a whole-history pass. Supplied observations visibly carry
`caller-attestation` provenance: the composition authenticates the producer separately. Digests
are not signatures or independent proof of external operations. Receipt verification re-inspects
current bytes and compares all observations, including expiry, instead of trusting a recomputed
checksum. Existing release/signature and semantic-report verification remain unchanged.
