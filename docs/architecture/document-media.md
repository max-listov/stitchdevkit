---
title: Document inline media and document checks
description: Browser-safe contract for Markdown inline images, videos and sounds under `<docs>/assets/<doc>/`, unified SVG refusal, comparison titles, and `devkit doc check` / `devkit doc attach`.
type: architecture
status: active
created: 2026-12-27 14:13 +04:00
updated: 2026-12-30 16:54 +04:00
---

# Document inline media and document checks

Inline images, videos and sounds in Markdown documents use standard relative Markdown image links pointing to files stored under `<docs>/assets/<doc-slug>/` (for example `../../assets/<doc-slug>/shot.png` from a backlog stage folder). `stitchdevkit/document-media` owns the browser-safe path, format, signature, and comparison-title contract, and `devkit doc` provides repository-wide checking and media attachment.

## Asset placement and formats

- **Canonical directory:** `<docs>/assets/<doc-slug>/`, derived by `documentAssetsDirOf(docPath)` from the document filename without `.md`/`.mdx`. Because the folder ignores backlog stage directories, relative paths from `backlog/<stage>/<task>.md` remain stable across stage moves.
- **Images and videos:** `png`, `jpg`, `jpeg`, `webp`, `avif`, `gif`, `mp4`, `webm`, sharing MIME types and byte ceilings directly with `EVIDENCE_MEDIA` in `stitchdevkit/evidence` (3 MiB raster images, 8 MiB GIF, 25 MiB compressed video).
- **Sounds:** `mp3`, `m4a`, `aac`, `wav`, `flac`, `ogg`, `opus`, up to 25 MiB, written as an image is: `![caption]` and the path. `documentMediaOf` answers `kind: 'audio'`. Task evidence does not take them.
- **Bytes of a sound:** `sniffMediaBytes` tells `m4a` from `mp4` by the major brand `M4A ` or `M4B `, and `opus` from `ogg` by its first page. `mediaBytesMatch('m4a', …)` accepts a general MPEG-4 brand too, because recorders write one.
- **Unified SVG policy:** SVG is refused everywhere in document media (local `.svg` paths, `publicPrefix` `/.../*.svg` paths, and `data:image/svg+xml` URLs) because SVG carries active executable markup. Diagrams use fenced code blocks (such as Mermaid) or raster formats.
- **Comparison titles:** `documentMediaState(title)` recognizes `"before"` and `"after"` (as well as localized equivalents) so two adjacent images in one paragraph form a side-by-side comparison while remaining ordinary Markdown elsewhere.

## Path containment (`resolveDocumentMedia`)

`resolveDocumentMedia(docPath, src, options?)` resolves every `src` deterministically without filesystem access:

| Input shape | Outcome |
|---|---|
| Relative path staying inside `<docs>/` (or sibling `docs/` / `assets/` for top-level documents such as `README.md`) with an allowed extension | `{ state: 'repository', path, kind }` |
| `https://...` or raster `data:image/(png\|jpeg\|webp\|gif\|avif);...` | `{ state: 'public', url, kind }` |
| Path matching caller-supplied `options.publicPrefix` (and optional `options.publicOrigins`) with no `..` segments and an allowed extension | `{ state: 'public', url, kind }` |
| Empty address, `http:` / `file:` / `javascript:` / `//`, arbitrary absolute path, traversal outside allowed roots, hidden dot-segment, backslash/NUL/malformed `%`-encoding, SVG, text/unknown extension, or a time of a video or a sound that cannot be read | `{ state: 'refused', reason, message }` |

`documentMediaMentions(markdown)` extracts inline Markdown image mentions (alt text, `src`, optional title) with 1-based line numbers while skipping YAML frontmatter, CommonMark fenced code blocks (respecting fence character and length), and inline code spans.

## A moment of a video or a sound

An address may name a moment by the temporal part of [Media Fragments](https://www.w3.org/TR/media-frags/#naming-time), the form a player of the browser reads itself:

| Written | `time` |
|---|---|
| `#t=5` | `{ start: 5, end: null }` |
| `#t=5,8` | `{ start: 5, end: 8 }` |
| `#t=,8` | `{ start: 0, end: 8 }` |
| `#t=00:05` | `{ start: 5, end: null }`; minutes and seconds take two digits, `#t=0:05` is refused |
| `#t=1:02:03.5` | `{ start: 3723.5, end: null }` |

- `resolveDocumentMedia` adds `time` to the reference of a video or a sound. Without `#t=` there is no `time`; for an image the fragment says nothing.
- `#t=x` and a range that ends no later than it starts are refused with `reason: 'time'`.
- `documentMediaMoments(docPath, markdown, options?)` lists the ordinary links that lead to a moment: `{ text, src, line, ref }`, `text` as it is written and `ref` from `resolveDocumentMedia`. Images are not in it, and neither is a link to a film without a time.
- Reading a time opens no file, so it works in a browser. `devkit doc check` and the `document media` step also compare it with the length of the file.

The check refuses a moment at or past the end of the file and a range that ends a second or more past it: an end in whole seconds is often the length rounded up. A file whose length cannot be read is a finding that says so. The length is that of the whole film, not of its sound. A file at an `https` address is not opened.

## CLI commands (`devkit doc`)

### `devkit doc check`

```bash
devkit doc check [paths...] [--documentation-roots <a,b>] [--public-prefix <prefix>] [--public-root <dir>] [--json]
```

Checks explicit Markdown files, directories, or declared documentation roots in one pass:

1. **Document data blocks:** validates built-in blocks (`callout`, `metrics`, `flow`, `timeline`, `graph`, `offers`, `benchmark`, `bench`, `mockup`), declared passport blocks (`rules.documentBlocks.schemas`), and refuses retired `base-*` fences ([document-data-blocks.md](./document-data-blocks.md)).
2. **Document media:** resolves every inline image, video and sound, and every link to a moment, via `resolveDocumentMedia`, verifies regular non-symlink files inside repository containment, checks the byte ceiling of the format, and validates leading bytes via `mediaBytesMatch`.
3. **Local Markdown links:** verifies that every local relative Markdown link outside frontmatter, fenced code, and inline code stays inside the repository root and points to an existing path.
   A link may also name a document of another repository, by the address the field `related` takes: `owner/repository:<task>.md` or `owner/repository:docs/<path>.md`. A task is named without its stage, so its next move breaks nothing. The repository is looked for among the ones `devkit projects` finds on this machine: a document it does not have is a finding, and a repository that is not here is named in a warning and in `linksNotChecked`, and is no finding.
4. **Header:** the YAML between the `---` lines can be read. A value with a colon in it (`title: One: two`) is refused with its line and the same value in quotes; the `document headers` step of `devkit quality check` refuses it too.
5. **Type and status:** a research, a decision and an architecture document say what they are and how they stand ([document-status.md](./document-status.md)).
6. **Readings:** the rows of `reviews` can be read, and no task has them ([document-status.md](./document-status.md#who-has-read-it)).
7. **Live numbers:** asks StitchMux whether it knows their names ([below](#live-numbers)).

Exits `0` when clean, `1` when findings exist, and `2` on invalid arguments or missing targets. With `--json`, emits `document-check/v1`.

### `devkit doc attach`

```bash
devkit doc attach <document.md> <media-file...> [--caption <text>] [--compare] [--json]
```

Validates each source file (allowed extension, non-symlink regular file, byte ceiling, and leading byte signature), copies it into `<docs>/assets/<doc-slug>/`, reuses an existing file silently when SHA-256 bytes match, refuses overwriting an existing file with different bytes, and prints ready-to-paste Markdown lines. Passing `--compare` requires exactly two files and annotates them with `"before"` and `"after"` titles. With `--json`, emits `document-attach/v1`.

## Live numbers

`[4/14](live:task/shop/web/totals)` names a number that StitchMux reads again while the document is shown. The words in the brackets are the last known value, and every other reader shows those. DevKit does not know the names itself. It asks `stitchmux`:

| When | What is asked | What follows |
|---|---|---|
| `devkit doc check`, and the `live numbers` step of `devkit quality check` | `stitchmux live check <files> --json` | an unknown name is a finding with its file, its line and how known names are written |
| `devkit task done`, and `devkit quality stamp --completed` | `stitchmux live keep <copy> --json` | each number stands in the closed document as it is now, in plain words, without its link |

- **Nobody to ask:** where `stitchmux` is absent, older or silent, the check says that the names were not checked, and stays green. Closing keeps the words of the document, takes the links away and says why.
- **A number that cannot be read** keeps the words of the document, and closing names it with the reason.
- **A number inside code** is an example of how one is written, and is left alone.
- A document without live numbers starts no program.

`devkit doc check --json` has them as `liveNumbers`: `count`, `unknown` and `notChecked`. `devkit task done --json` has `liveNumbers` with `count` and `notRead`, when the task had any.

## Quality gate integration

`devkit quality check` runs the `document media` step automatically over declared documentation roots alongside `evidence` and `document blocks`, ensuring broken links, symlinks, SVG assets, oversized files, and mismatched file signatures fail before release.
