---
title: Task evidence v3 contract
description: The commands that build, check and compare evidence, browser-safe Zod schemas, file rules, layout derivation and byte-signature verification for version 3 task evidence folders under `<docs>/evidence/<task>/`.
type: architecture
status: active
created: 2026-12-27 14:13 +04:00
updated: 2026-12-30 19:20 +04:00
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

## Commands

```bash
devkit evidence build <task.md> [--keep-png] [--json]
devkit evidence check [paths...]
devkit evidence collage <proof.json> [--svg-only] [--json]
```

They are answered by the DevKit of the machine, whatever version the project of the task has installed.

### `devkit evidence build`

Put the shots into `<docs>/evidence/<task>/` and write a draft of `evidence.json` beside them: `version`, and for a round `capturedAt` and its `items` with `name` and `shots`. The build finishes it:

- `task` is the path of the task from the root of its repository. A round without an `id` is `r1`, `r2` and so on. An item without one is named after its `name`, or after its first file when the name has no Latin letters. An `id` that is written stays.
- The last round without a `source` gets the commit and the branch of `HEAD`, if it was captured within the last two days. The commit of today would name code that older shots never saw.
- Each file of the last round is stored in the form a repository keeps, and files of earlier rounds are not touched:
  - a PNG or JPEG becomes a lossless WebP when that is smaller, by the first of `cwebp`, `magick` and `ffmpeg` the machine has; `--keep-png` leaves it as it is;
  - a recording (`mov`, `mkv`, `avi`, `m4v`), and an `mp4`, `webm` or `gif` over its limit, becomes an H.264 `mp4` without sound, at most 1920 pixels wide;
  - a file whose content is of another type than its name says gets the name of what it is.
- What `proves` says has to be a part of an acceptance item of the task.
- The manifest is formatted by the Biome of the repository, when it has one.

It prints the `## Evidence` section for the text of the task, in the words of `rules.vocabulary`; what became of each file goes to the error stream. A refusal leaves the folder as it was: the files that were replaced go only after the manifest is written.

### `devkit evidence check`

Checks what `devkit quality evidence` checks and writes nothing. A path is a repository, its documents, one evidence folder, or a task. A task is also asked whether it has evidence, and whether its acceptance items say what `proves` claims. The check of a whole repository does not ask the second: an item reworded after its evidence was taken does not break the gate.

### `devkit evidence collage`

Puts each pair of pictures side by side in their own pixels, and all pairs on one sheet, as SVG and PNG:

```json
{
  "title": "Settings",
  "labels": { "before": "Before", "after": "After" },
  "pairs": [
    { "name": "Phone", "viewport": "390x844", "before": "before.png", "after": "after.png" }
  ]
}
```

- Paths are read from the folder of this file. PNG, JPEG, WebP and SVG are taken. Two pictures of different sizes are refused: making them equal would change what they prove.
- The collages and `proof-manifest.json` go to `collages/<title>/` in the cache of DevKit. `outputDir` names another folder inside the cache of the account.
- The PNG is drawn by Chromium: the one `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` names, else the newest headless shell of Playwright, else its Chromium, else the installed browser, each with an empty profile. A picture that was not drawn is an error with its reason, and the SVG stays. `--svg-only` asks for no PNG.

## Quality gate enforcement

`devkit quality evidence` and the `evidence` step of `devkit quality check` inspect every `<docs>/evidence/<task>/` folder across declared documentation roots:

1. Refuses `<docs>/proof-of-work/` directories and any symlink anywhere under `<docs>/evidence/`.
2. Parses `evidence.json` strictly with `EvidenceManifestSchema` and reports unsupported versions or field-level schema findings.
3. Verifies that every file referenced in `rounds[].items[].shots[].file` exists as a regular file inside the folder, fits within its `EVIDENCE_MEDIA` byte ceiling, and matches its extension's byte signature (`mediaBytesMatch`).
4. Verifies that a matching `<task>.md` exists in one of the canonical backlog stages.
5. Refuses a manifest whose `task` is another task than the one the folder is named after. The stage in the path may be an earlier one.
