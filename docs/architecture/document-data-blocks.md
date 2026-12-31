---
title: Document data blocks
description: The schemas of built-in and records document data blocks, the check of documents by them, and what every program that shows documents says of the blocks it draws.
type: architecture
status: active
created: 2026-12-20 05:15 +04:00
updated: 2026-12-30 06:44 +04:00
---

# Document data blocks

Structured Markdown documents carry machine-readable fenced blocks under the built-in block names and project-owned hyphenated record fences. All of them are JSON but one: `mockup` is a piece of HTML. `stitchdevkit/quality/document-blocks` is the single browser-safe TypeScript + Zod contract shared by viewers, renderers, document checkers and `devkit quality`.

## Export surface

`stitchdevkit/quality/document-blocks` has zero `node:*`, `bun:*`, or UI framework dependencies and bundles directly for browsers and servers alike.

| Block fence | Schema | Purpose |
|---|---|---|
| `callout` | `CalloutSchema` | Highlighted note with `tone`, optional `title`, and `body` |
| `metrics` | `MetricsSchema` | 1–12 metric tiles (`label`, `value`, optional `hint`, `tone`, and a small `chart`), with an optional `source` |
| `chart` | `ChartSchema` | Numbers over time, compared by name, or as parts of a whole: see [A chart](#a-chart) |
| `flow` | `FlowSchema` | 2–12 sequential steps (`label`, optional `sub`, `state`) |
| `timeline` | `TimelineSchema` | 1–24 chronological events with optional `legend` |
| `graph` | `GraphSchema` | Author-positioned grid graph (`nodes` on `col`/`row`, `edges`) |
| `offers` | `OffersBlockSchema` | Comparable offers with brand registry, currency USD-equivalent check, HTTP(S) credential-free URLs, IANA time zone and freshness helpers (`offerFreshness`, `offerActionLabel`) |
| `benchmark` | `TextBenchBlockSchema` | Text model benchmark table plus sidecar `TextBenchDetailsSchema` and `BenchArtifactFileSchema` |
| `bench` | `BenchBlockSchema` | General multi-modality benchmark series (`BenchSeriesSchema`, variants, tasks, attempts, measurements, gaps and summary helpers) |
| `mockup` | `MockupSchema` | A drawn interface, written in HTML: see [A mockup](#a-mockup) |
| `<owner>-<name>` (non-`base-*`) | `readRecords` | Generic hyphenated JSON array of non-empty flat objects with scalar or scalar-array values |

## Strict parsing and Markdown checking

- `DOCUMENT_BLOCK_SCHEMAS` maps each built-in fence name to its Zod schema (`DocumentBlockName`, `isKnownDocumentBlock`).
- `readDocumentBlock(lang, code, extraSchemas?)` returns the text of a `mockup` as it was written. Of every other block it parses strict JSON, runs Zod validation and inspects the parsed output against raw input keys (`droppedFields`) so mistyped or unknown fields (such as `text` instead of `body`) always return `{ ok: false, kind: 'invalid' }` naming the dotted path. Retired `base-*` names return `{ ok: false, kind: 'unknown' }` naming the replacement without `base-`, with no fallback.
- `checkDocumentBlocks(markdown, extraSchemas?)` walks CommonMark fenced code blocks (3+ backticks or tildes), skips nested fences inside longer outer example fences (4+ backticks/tildes), reports unclosed built-in/declared fences, refuses any retired `base-*` fence naming its replacement, and returns `{ line, lang, message }[]`.
- A `question` fence is refused in a document. The block belongs to the answer of an agent: StitchMux draws it there with buttons and sends the choice back, and `stitchmux help asked` tells its format. In a document write the options as text or a table. A repository that declares a block of this name keeps it.
- `exportDocumentBlockJsonSchemas(extraSchemas?)` emits plain JSON Schema objects generated from the Zod contracts.

## A chart

`chart` holds the numbers and what they are. The program that shows the document chooses the colours, the axis and the size.

| `kind` | Shows | Limits |
|---|---|---|
| `line` | Series over time or over ordered names, on one axis | 1–4 series, 2–400 points |
| `columns` | A column for every point | 1 series, 2–60 points |
| `bars` | Names compared by how much they have, and what that is made of | 2–16 rows, or one row of parts; 2–4 parts |

```json
{
  "kind": "columns",
  "title": "Time in the queue",
  "hint": "median of a day",
  "unit": "min",
  "source": { "from": "the run log of the build server", "at": "2026-01-14 12:00 +00:00" },
  "absent": "no record",
  "scale": "time",
  "x": ["2026-01-10", "2026-01-11", "2026-01-14"],
  "series": [{ "name": "waited", "values": [4, null, 0] }]
}
```

- **`title`, `unit` and `source` are required.** The unit stands after every number. `source` is `{ from, at }` (`ChartSourceSchema`): what was read or measured and on what machine or in what account, and the time of that reading, not of the document.
- **A gap is not zero.** What was not measured is `null`, and `absent` says in a word what that means. Zero is a measured number. Negative numbers are refused.
- **`scale: 'time'`** puts the points at their own time, not at even steps. All of them are written in one form, `YYYY-MM-DD` or `YYYY-MM-DD HH:MM[:SS] [+HH:MM]`, each later than the one before. `chartInstant` gives the instant of such a time, so a program that draws does not read it a second time; a time without an offset is UTC.
- **`scale: 'names'`** puts the points evenly, in the given order.
- **`bars`** has `rows` (`ChartRowSchema`), and each row has one of two: `value`, or `values` with a number for each of `parts`. Rows of both kinds stand in one chart. `parts` is written when a row has `values`, and only then. A part cannot be `null`: without it there is no whole.
- **`look: 'cells'`** asks for cells that can be counted. Where every row has `value`, the cells are a share of a hundred: the unit is `%` and no value is over 100. Where every row has `values`, a cell is one unit. A chart with both is refused.
- **The kind `parts`** of 0.337.0 showed the same as `bars` with `values`. `readDocumentBlock` returns such a block as `bars`, so an answer said earlier is still drawn. `checkDocumentBlocks`, and with it `devkit doc check`, refuses it in a document and says how to write it.
- Two series, points, rows or parts of one name are refused, and so is a whole of zeros.

```json
{
  "kind": "bars",
  "title": "Memory of the programs",
  "unit": "MB",
  "source": { "from": "the process table of the build server", "at": "2026-01-14 12:00 +00:00" },
  "parts": ["application", "services"],
  "rows": [
    { "name": "Editor", "values": [867, 2051] },
    { "name": "Messenger", "value": 275 }
  ]
}
```

A tile of `metrics` may have a `chart` of its own, `{ kind, values, mark? }` (`MetricChartSchema`): the course of the number, without words. `mark` is the place of the value the tile names, counted from 0; without it that is the last one. `metrics` with such a tile must have a `source`, the same `{ from, at }`. A tile holds 120 values as `line`, 31 as `columns`, 6 as `bars` and 4 as `parts`.

## A mockup

`mockup` shows an interface that is not there yet: a window, a list, a menu. Its text is a piece of HTML, not JSON, with a style of its own if it needs one.

````markdown
```mockup
<style>
  .quay { padding: 12px; border-radius: 10px; background: #16324a; color: #fff }
</style>
<div class="quay">
  <b>Lighthouse keeper</b>
  <details><summary>Lamps on duty</summary><p>Two of three</p></details>
</div>
```
````

| Refused | Instead |
|---|---|
| `script`, attributes `on…`, addresses `javascript:` | `<details>` opens and closes without a script |
| `iframe`, `frame`, `object`, `embed`, `applet` | Draw what the other page shows |
| `form` | The fields without it |
| `link`, `@import`, `meta`, `base` | The style in `<style>` |
| Any address but `#name` of a part of the mockup and `data:image/…`, also in `url(…)` and `image-set(…)`; a link may only be `#name` | A picture the program knows by name is named in an attribute `data-…` |
| `srcset` | One picture in `src` |
| A length counted from the height of the window, such as `vh`, `dvh` or `vmin` | The height in `px`: the place of a mockup grows with what is in it, and such a height would grow without end |
| A tag that is not closed, closes nothing or never ends | A mockup ends where its block ends, so the page around it stays whole. `li`, `p`, `td` and others that HTML lets end alone may stay open |
| More than 65 536 characters (`MOCKUP_MAX_CHARACTERS`), or no element at all | Two mockups |

The refusal names the line of the block and the reason, up to five of them: `cannot be drawn: line 2: <script> — a mockup runs no scripts: …`.

**The check helps the author and is not the protection of the reader.** A program that draws a mockup shows text somebody else wrote. It keeps scripts and the network out itself, with a content security policy, and keeps the style of the mockup from the rest of the page.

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
          "draws": ["callout", "metrics", "chart", "flow", "timeline", "graph", "records"],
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
