---
title: Document data blocks
description: The schemas of built-in and records document data blocks, the check of documents by them, and what every program that shows documents says of the blocks it draws.
type: architecture
status: active
created: 2026-12-20 05:15 +04:00
updated: 2026-12-27 14:07 +04:00
---

# Document data blocks

Structured Markdown documents carry machine-readable fenced JSON blocks under the eight built-in block names and project-owned hyphenated record fences. `stitchdevkit/quality/document-blocks` is the single browser-safe TypeScript + Zod contract shared by viewers, renderers, document checkers and `devkit quality`.

## Export surface

`stitchdevkit/quality/document-blocks` has zero `node:*`, `bun:*`, or UI framework dependencies and bundles directly for browsers and servers alike.

| Block fence | Schema | Purpose |
|---|---|---|
| `callout` | `CalloutSchema` | Highlighted note with `tone`, optional `title`, and `body` |
| `metrics` | `MetricsSchema` | 1–12 metric tiles (`label`, `value`, optional `hint`, `tone`) |
| `flow` | `FlowSchema` | 2–12 sequential steps (`label`, optional `sub`, `state`) |
| `timeline` | `TimelineSchema` | 1–24 chronological events with optional `legend` |
| `graph` | `GraphSchema` | Author-positioned grid graph (`nodes` on `col`/`row`, `edges`) |
| `offers` | `OffersBlockSchema` | Comparable offers with brand registry, currency USD-equivalent check, HTTP(S) credential-free URLs, IANA time zone and freshness helpers (`offerFreshness`, `offerActionLabel`) |
| `benchmark` | `TextBenchBlockSchema` | Text model benchmark table plus sidecar `TextBenchDetailsSchema` and `BenchArtifactFileSchema` |
| `bench` | `BenchBlockSchema` | General multi-modality benchmark series (`BenchSeriesSchema`, variants, tasks, attempts, measurements, gaps and summary helpers) |
| `<owner>-<name>` (non-`base-*`) | `readRecords` | Generic hyphenated JSON array of non-empty flat objects with scalar or scalar-array values |

## Strict parsing and Markdown checking

- `DOCUMENT_BLOCK_SCHEMAS` maps each of the eight built-in fence names to its Zod schema (`DocumentBlockName`, `isKnownDocumentBlock`).
- `readDocumentBlock(lang, code, extraSchemas?)` parses strict JSON, runs Zod validation and inspects the parsed output against raw input keys (`droppedFields`) so mistyped or unknown fields (such as `text` instead of `body`) always return `{ ok: false, kind: 'invalid' }` naming the dotted path. Retired `base-*` names return `{ ok: false, kind: 'unknown' }` naming the replacement without `base-`, with no fallback.
- `checkDocumentBlocks(markdown, extraSchemas?)` walks CommonMark fenced code blocks (3+ backticks or tildes), skips nested fences inside longer outer example fences (4+ backticks/tildes), reports unclosed built-in/declared fences, refuses any retired `base-*` fence naming its replacement, and returns `{ line, lang, message }[]`.
- `exportDocumentBlockJsonSchemas(extraSchemas?)` emits plain JSON Schema objects generated from the Zod contracts.

## Blocks of a repository's own

A repository that draws a block of its own names the module with its schemas in `.passport.json`:

```json
{ "rules": { "documentBlocks": { "schemas": "src/document-blocks.ts" } } }
```

```ts
export const documentBlockSchemas = {
  storyboard: z.strictObject({ scenes: z.array(SceneSchema) }),
};
```

`doc-blocks` and the `document blocks` step of `check` then read these blocks as strictly as the built-in ones:
a field the schema does not have is refused, and any retired `base-*` name is refused. A name this package
defines (or `records`) cannot be redefined. The module is run, so it belongs to the repository: a path that
leaves it is refused, and so is a module that does not load or exports something else. The schemas are
the project's own Zod objects; the version of Zod need not be this package's.

## Programs that show documents

A program that shows documents says in `.passport.json` what it does with every block. One entry of `views` is one place: a window, a page, a PDF.

```json
{
  "rules": {
    "documentBlocks": {
      "views": {
        "window": {
          "draws": ["callout", "metrics", "flow", "timeline", "graph", "records"],
          "leaves": {
            "offers": "the window has no price cards yet",
            "benchmark": "read in the browser",
            "bench": "read in the browser"
          },
          "prints": ["swift", "run", "document-text"],
          "on": ["darwin"]
        }
      }
    }
  }
}
```

| Field | What it says |
|---|---|
| `draws` | The blocks this place draws. `records` stands for the lists of other tools |
| `leaves` | The blocks it does not draw, each with its reason |
| `prints` | A command of the repository. It gets the path of a Markdown document as its last argument, shows it the way a person sees it and prints the words they can read before they open anything: words, not markup |
| `on` | The systems the command runs on, `darwin` or `linux`. Without it the command runs everywhere |

`devkit quality doc-views [view...] [--json]`, and the `document views` step of `check`, then judge every view:

- A block that is in neither list is a finding with its name. So a block that is new in this package is seen at the next update by every
  program that shows documents. Blocks of the repository's own are asked for too.
- The command gets a sample document with one block of every kind. A block in `draws` has to show its words and not its code. A block in
  `leaves` has to show a card with the name of the block, and the code only when the card is opened.
- On another system the lists are judged and the sample is not shown. The step says so.

The command may be written in any language: it has 180 seconds and ends with 0. `devkit quality doc-views --sample` prints the sample,
`documentBlockSample()` returns it, and `judgeDocumentView(view, text)` gives the same findings inside a test of the program.
The words prove that a block is drawn, not that it is drawn well: colours and layout are for the program's own tests.
A repository that shows no documents declares nothing. One that shows them and does not say so is not found by this check.

## CLI and quality gate

- `devkit quality doc-blocks [paths...] [--documentation-roots <a,b>] [--schemas] [--json]` checks explicit Markdown files, directories or the repository's declared documentation roots.
- Findings print as `<file>:<line> <lang> — <message>` with exit code `1`; clean documents exit `0`; `--schemas` emits the full JSON Schema catalogue and exits `0`.
- `devkit quality check` runs the `document blocks` step automatically over the repository's documentation roots alongside `evidence` and `changelog`.
