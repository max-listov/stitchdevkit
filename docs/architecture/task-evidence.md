---
title: Task evidence v3 contract
description: Browser-safe Zod schemas, file rules, layout derivation and byte-signature verification for version 3 task evidence folders under `<docs>/evidence/<task>/`.
type: architecture
status: active
created: 2026-12-27 14:13 +04:00
updated: 2026-12-27 14:13 +04:00
---

# Task evidence v3 contract

Task acceptance artifacts live beside the repository backlog under `<docs>/evidence/<task-slug>/` with a single canonical manifest format: `evidence.json` version 3. `stitchdevkit/evidence` is the single browser-safe TypeScript and Zod contract shared by viewers, packaging tools, and `devkit quality`.

## Directory layout

```text
<docs>/evidence/<task-slug>/
├── evidence.json          # version 3 manifest (EvidenceManifestSchema)
├── before.webp            # comparison baseline
├── after.webp             # comparison result
├── walkthrough.mp4        # bounded interaction recording
└── checks.log             # command output or API response
```

- `<docs>` is the directory containing `backlog/` (such as `docs/` or `data/docs/`).
- The evidence folder path is derived solely from the task filename (`evidenceDirOf`), not its backlog stage folder, so moving a task across `inbox -> planned -> in-progress -> done` never moves its evidence.
- Legacy `<docs>/proof-of-work/` directories and non-v3 manifests are refused without conversion or fallback.

## Export surface (`stitchdevkit/evidence`)

`stitchdevkit/evidence` has zero `node:*`, `bun:*`, or UI framework dependencies and bundles cleanly for browsers and Node/Bun runtimes.

| Export | Role |
|---|---|
| `EVIDENCE_DIR`, `EVIDENCE_MANIFEST`, `EVIDENCE_VERSION` (`3`) | Canonical directory name, manifest filename, and sole supported version |
| `EVIDENCE_MEDIA`, `evidenceMediaOf` | Allowed extensions, MIME types, and repository-safe byte ceilings |
| `EvidenceFileSchema`, `EvidenceIdSchema`, `EvidenceViewportSchema`, `EvidenceShotStateSchema`, `EvidenceSourceSchema`, `EvidenceShotSchema`, `EvidenceItemSchema`, `EvidenceRoundSchema`, `EvidenceManifestSchema` | Strict Zod schemas and companion output types for manifests, rounds, items, and shots |
| `evidenceDirOf`, `evidenceFiles`, `evidenceShape` | Folder path computation, shot file extraction, and derived layout (`single \| series \| compare \| defect`) |
| `evidenceMatchText`, `evidenceProves` | Case- and whitespace-insensitive matching between `proves` fragments and acceptance checkbox text |
| `evidenceManifestProblems` | Human-readable diagnostics separating unsupported manifest versions from field-level schema issues |
| `mediaBytesMatch`, `sniffMediaBytes` | Pure `Uint8Array` magic-byte verification and format sniffing |

### Allowed media and ceilings

| Extensions | Category | Content type | Maximum size |
|---|---|---|---|
| `png`, `jpg`, `jpeg`, `webp`, `avif` | `image` | `image/png`, `image/jpeg`, `image/webp`, `image/avif` | 3 MiB |
| `gif` | `image` | `image/gif` | 8 MiB |
| `mp4`, `webm` | `video` | `video/mp4`, `video/webm` | 25 MiB |
| `txt`, `log`, `json` | `text` | `text/plain; charset=utf-8`, `application/json; charset=utf-8` | 512 KiB |

SVG, HTML, and arbitrary binaries are outside `EVIDENCE_MEDIA` and are refused by both `EvidenceFileSchema` and `mediaBytesMatch`.

### Manifest invariants

- **Flat file names:** `shots[].file` names a single file inside the task evidence folder (no `/`, no `..`, allowed extension, and never `evidence.json`).
- **Comparison discipline:** `state: 'after'` requires at least one `state: 'before'` shot in the same item, and comparison shots cannot be mixed with plain stateless shots inside one item.
- **Derived shape (`evidenceShape`):** one plain shot is `single`; multiple plain shots are `series`; `before` + `after` is `compare`; `before` alone is `defect`.
- **Unique identifiers:** round `id` values are unique within a manifest, and item `id` values are unique within each round.
- **Scope boundary:** `stitchdevkit/evidence` defines only the artifact manifest and file contract. Review verdicts and UI mutations are explicitly out of scope.

## Quality gate enforcement

`devkit quality evidence` and the `evidence` step of `devkit quality check` inspect every `<docs>/evidence/<task>/` folder across declared documentation roots:

1. Refuses `<docs>/proof-of-work/` directories and any symlink anywhere under `<docs>/evidence/`.
2. Parses `evidence.json` strictly with `EvidenceManifestSchema` and reports unsupported versions or field-level schema findings.
3. Verifies that every file referenced in `rounds[].items[].shots[].file` exists as a regular file inside the folder, fits within its `EVIDENCE_MEDIA` byte ceiling, and matches its extension's byte signature (`mediaBytesMatch`).
4. Verifies that a matching `<task>.md` exists in one of the canonical backlog stages.
