---
title: Document inline media and document checks
description: Browser-safe contract for Markdown inline images and videos under `<docs>/assets/<doc>/`, unified SVG refusal, comparison titles, and `devkit doc check` / `devkit doc attach`.
type: architecture
status: active
created: 2026-12-27 14:13 +04:00
updated: 2026-12-27 14:13 +04:00
---

# Document inline media and document checks

Inline illustrations in Markdown documents use standard relative Markdown image links pointing to files stored under `<docs>/assets/<doc-slug>/` (for example `../../assets/<doc-slug>/shot.png` from a backlog stage folder). `stitchdevkit/document-media` owns the browser-safe path, format, signature, and comparison-title contract, and `devkit doc` provides repository-wide checking and media attachment.

## Asset placement and formats

- **Canonical directory:** `<docs>/assets/<doc-slug>/`, derived by `documentAssetsDirOf(docPath)` from the document filename without `.md`/`.mdx`. Because the folder ignores backlog stage directories, relative paths from `backlog/<stage>/<task>.md` remain stable across stage moves.
- **Allowed formats:** `DOCUMENT_MEDIA_EXTENSIONS` (`png`, `jpg`, `jpeg`, `webp`, `avif`, `gif`, `mp4`, `webm`), sharing MIME types and byte ceilings directly with `EVIDENCE_MEDIA` in `stitchdevkit/evidence` (3 MiB raster images, 8 MiB GIF, 25 MiB compressed video).
- **Unified SVG policy:** SVG is refused everywhere in document media (local `.svg` paths, `publicPrefix` `/.../*.svg` paths, and `data:image/svg+xml` URLs) because SVG carries active executable markup. Diagrams use fenced code blocks (such as Mermaid) or raster formats.
- **Comparison titles:** `documentMediaState(title)` recognizes `"before"` and `"after"` (as well as localized equivalents) so two adjacent images in one paragraph form a side-by-side comparison while remaining ordinary Markdown elsewhere.

## Path containment (`resolveDocumentMedia`)

`resolveDocumentMedia(docPath, src, options?)` resolves every `src` deterministically without filesystem access:

| Input shape | Outcome |
|---|---|
| Relative path staying inside `<docs>/` (or sibling `docs/` / `assets/` for top-level documents such as `README.md`) with an allowed extension | `{ state: 'repository', path, kind }` |
| `https://...` or raster `data:image/(png\|jpeg\|webp\|gif\|avif);...` | `{ state: 'public', url, kind }` |
| Path matching caller-supplied `options.publicPrefix` (and optional `options.publicOrigins`) with no `..` segments and an allowed raster/video extension | `{ state: 'public', url, kind }` |
| Empty address, `http:` / `file:` / `javascript:` / `//`, arbitrary absolute path, traversal outside allowed roots, hidden dot-segment, backslash/NUL/malformed `%`-encoding, SVG, or text/unknown extension | `{ state: 'refused', reason, message }` |

`documentMediaMentions(markdown)` extracts inline Markdown image mentions (alt text, `src`, optional title) with 1-based line numbers while skipping YAML frontmatter, CommonMark fenced code blocks (respecting fence character and length), and inline code spans.

## CLI commands (`devkit doc`)

### `devkit doc check`

```bash
devkit doc check [paths...] [--documentation-roots <a,b>] [--public-prefix <prefix>] [--public-root <dir>] [--json]
```

Checks explicit Markdown files, directories, or declared documentation roots in one pass:

1. **Document data blocks:** validates built-in blocks (`callout`, `metrics`, `flow`, `timeline`, `graph`, `offers`, `benchmark`, `bench`), declared passport blocks (`rules.documentBlocks.schemas`), and refuses retired `base-*` fences ([document-data-blocks.md](./document-data-blocks.md)).
2. **Document media:** resolves every inline image/video via `resolveDocumentMedia`, verifies regular non-symlink files inside repository containment, checks `EVIDENCE_MEDIA` byte ceilings, and validates leading bytes via `mediaBytesMatch`.
3. **Local Markdown links:** verifies that every local relative Markdown link outside frontmatter, fenced code, and inline code stays inside the repository root and points to an existing path.

Exits `0` when clean, `1` when findings exist, and `2` on invalid arguments or missing targets. With `--json`, emits `document-check/v1`.

### `devkit doc attach`

```bash
devkit doc attach <document.md> <media-file...> [--caption <text>] [--compare] [--json]
```

Validates each source file (allowed raster/video extension, non-symlink regular file, byte ceiling, and leading byte signature), copies it into `<docs>/assets/<doc-slug>/`, reuses an existing file silently when SHA-256 bytes match, refuses overwriting an existing file with different bytes, and prints ready-to-paste Markdown lines. Passing `--compare` requires exactly two files and annotates them with `"before"` and `"after"` titles. With `--json`, emits `document-attach/v1`.

## Quality gate integration

`devkit quality check` runs the `document media` step automatically over declared documentation roots alongside `evidence` and `document blocks`, ensuring broken links, symlinks, SVG assets, oversized files, and mismatched file signatures fail before release.
