---
title: Document data blocks
description: Browser-safe Zod schemas, strict unknown-field parser, Markdown fence validator, JSON Schema exporter and CLI gate for `base-*` and hyphenated records blocks.
type: architecture
status: active
created: 2026-12-20 05:15 +04:00
updated: 2026-12-20 05:15 +04:00
---

# Document data blocks

Structured Markdown documents carry machine-readable fenced JSON blocks under the `base-*` namespace and project-owned hyphenated record fences. `stitchdevkit/quality/document-blocks` is the single browser-safe TypeScript + Zod contract shared by viewers, renderers, document checkers and `devkit quality`.

## Export surface

`stitchdevkit/quality/document-blocks` has zero `node:*`, `bun:*`, or UI framework dependencies and bundles directly for browsers and servers alike.

| Block fence | Schema | Purpose |
|---|---|---|
| `base-callout` | `CalloutSchema` | Highlighted note with `tone`, optional `title`, and `body` |
| `base-metrics` | `MetricsSchema` | 1–12 metric tiles (`label`, `value`, optional `hint`, `tone`) |
| `base-flow` | `FlowSchema` | 2–12 sequential steps (`label`, optional `sub`, `state`) |
| `base-timeline` | `TimelineSchema` | 1–24 chronological events with optional `legend` |
| `base-graph` | `GraphSchema` | Author-positioned grid graph (`nodes` on `col`/`row`, `edges`) |
| `base-offers` | `OffersBlockSchema` | Comparable offers with brand registry, currency USD-equivalent check, HTTP(S) credential-free URLs, IANA time zone and freshness helpers (`offerFreshness`, `offerActionLabel`) |
| `base-benchmark` | `TextBenchBlockSchema` | Legacy text model benchmark table plus sidecar `TextBenchDetailsSchema` and `BenchArtifactFileSchema` |
| `base-bench` | `BenchBlockSchema` | General multi-modality benchmark series (`BenchSeriesSchema`, variants, tasks, attempts, measurements, gaps and summary helpers) |
| `<owner>-<name>` (non-`base-*`) | `readRecords` | Generic hyphenated JSON array of non-empty flat objects with scalar or scalar-array values |

## Strict parsing and Markdown checking

- `DOCUMENT_BLOCK_SCHEMAS` maps each of the eight built-in `base-*` fence names to its Zod schema (`DocumentBlockName`, `isBaseBlock`, `isKnownDocumentBlock`).
- `readDocumentBlock(lang, code, extraSchemas?)` parses strict JSON, runs Zod validation and inspects the parsed output against raw input keys (`droppedFields`) so mistyped or unknown fields (such as `text` instead of `body`) always return `{ ok: false, kind: 'invalid' }` naming the dotted path.
- `checkDocumentBlocks(markdown, extraSchemas?)` walks CommonMark fenced code blocks (3+ backticks or tildes), skips nested fences inside longer outer example fences (4+ backticks/tildes), reports unclosed `base-*` fences and returns `{ line, lang, message }[]`.
- `exportDocumentBlockJsonSchemas(extraSchemas?)` emits plain JSON Schema objects generated from the Zod contracts.

## Blocks of a repository's own

A repository that draws a block of its own names the module with its schemas in `.passport.json`:

```json
{ "rules": { "documentBlocks": { "schemas": "src/document-blocks.ts" } } }
```

```ts
export const documentBlockSchemas = {
  'base-storyboard': z.strictObject({ scenes: z.array(SceneSchema) }),
};
```

`doc-blocks` and the `document blocks` step of `check` then read these blocks as strictly as the built-in ones:
a field the schema does not have is refused, and a `base-*` block nobody declared stays unknown. A name
this package defines cannot be redefined. The module is run, so it belongs to the repository: a path that
leaves it is refused, and so is a module that does not load or exports something else. The schemas are
the project's own Zod objects; the version of Zod need not be this package's.

## CLI and quality gate

- `devkit quality doc-blocks [paths...] [--documentation-roots <a,b>] [--schemas] [--json]` checks explicit Markdown files, directories or the repository's declared documentation roots.
- Findings print as `<file>:<line> <lang> — <message>` with exit code `1`; clean documents exit `0`; `--schemas` emits the full JSON Schema catalogue and exits `0`.
- `devkit quality check` runs the `document blocks` step automatically over the repository's documentation roots alongside `evidence` and `changelog`.
