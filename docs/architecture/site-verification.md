---
title: Verify a dynamic site before release
description: Check the sitemap, server-rendered HTML, crawler policy and response budgets on a local stand, then compare two builds.
type: architecture
status: active
created: 2026-12-13 00:06 +04:00
updated: 2026-12-13 00:06 +04:00
---

# Verify a dynamic site before release

`devkit site verify` sends GET requests to a local stand, checks every page in its HTTP sitemap and writes
a report. It requires `--full`. It never deploys, executes page JavaScript or queries a search engine.
The [static release probe](./static-site-release.md) reads a sitemap from disk. `devkit verify [consumer-root]`
checks the installation or runs its declared gates.

## Try two builds

Copy [site-verification.ts](../../examples/site-verification.ts) into a project with an installed
`stitchdevkit` package. Run it from that project's root in the shared queue.

```bash
devkit run --label site-check --kind test --memory-mb 512 --wait 1200 -- bun --no-env-file site-verification.ts
```

The example starts a temporary loopback listener. It requires exit 0 for the first build and exit 1
with `https://catalog.test/guide HTTP 200 header-noindex` for the second. It checks both observations
in the comparison and removes its scratch directory. The child commands receive an empty environment.

## Describe the stand

Write `candidate.json` using the actual public origins, local listeners and immutable build ID.
In this example an independent inventory expects one English page and its French translation.

```json
{
  "schema": "site-profile/v1",
  "build": "candidate-17",
  "buildFile": "BUILD_ID",
  "origins": [{"origin": "https://catalog.test", "target": "http://127.0.0.1:8080"}],
  "sitemap": "https://catalog.test/sitemap.xml",
  "robots": {"agent": "PageBot", "crawl": "allow", "index": "allow"},
  "languages": ["en", "fr"],
  "expectedUrls": ["https://catalog.test/guide", "https://catalog.test/fr/guide"],
  "publicPaths": ["https://catalog.test/guide", "https://catalog.test/fr/guide"],
  "thresholds": {"ttfbMs": 800, "wireBytes": 100000, "htmlBytes": 400000},
  "limits": {"concurrency": 4, "requestsPerSecond": 10, "maxTargets": 50000}
}
```

- Each public HTTP or HTTPS origin maps to a numeric loopback origin or to an absolute `unix` socket
  path in place of `target`. Supply origins without trailing slashes. The public name travels in
  `Host` and in TLS SNI for an HTTPS listener. Configure a stand you control without production keys.
- `build` identifies the served bytes. Supply `buildFile` to require the trimmed contents of a file
  relative to the profile to match at both ends. Without it the caller owns the build identity.
- `expectedUrls` is optional. The application supplies this independent, duplicate-free list and owns
  eligibility and domain-specific canonicalization. Missing and unexpected entries fail separately.
- `publicPaths` explicitly authorizes exact, query-free URLs for human-readable output. Leave it out
  to show only digests. Keep profiles private and never authorize a path containing a secret.

## Run and resume

Use a fresh report path and an optional fresh checkpoint in an existing directory.

```bash
devkit run --label site-check --kind test --memory-mb 1024 --wait 1200 -- ./node_modules/.bin/devkit site verify --config candidate.json --report candidate.report.json --checkpoint candidate.jsonl --full
```

After SIGINT or SIGTERM, use the same arguments with `--resume`.

```bash
devkit run --label site-check --kind test --memory-mb 1024 --wait 1200 -- ./node_modules/.bin/devkit site verify --config candidate.json --report candidate.report.json --checkpoint candidate.jsonl --resume --full
```

Each complete observation appends a checksummed line to a locked, mode 0600 checkpoint.
Reopening validates the profile, build, listener mapping, all nested sitemap and robots bytes, URL
membership, uniqueness and record checksums. Missing and unfinished pages are asked again.
A mismatched or damaged checkpoint requires a new run. Treat this local file as trusted input.
Checksums detect corruption and provide no authentication against an editor.

The verifier rereads every sitemap and robots document before publishing the report. Changed bytes,
incomplete coverage, cancellation or discovery failure prevent publication. An interrupted run
retains completed rows. A complete run with page failures publishes the findings and returns 1.
Check results describe the sampled responses and cannot exclude changes between reads.

## What the crawler checks

The crawler parses UTF-8 XML, accepts nested `sitemapindex` and `urlset` documents and rejects DTDs,
empty maps, malformed entries, duplicate locations and cycles. It retains each absolute URL with its
origin and query. User information, fragments, out-of-scope origins and ambiguous redirect targets
are refused. Every hop uses a fresh allowlisted GET without a proxy, authorization or cookies.

A page must return a direct 200 with `text/html`. The report keeps the status chain even when a
redirect eventually reaches a 200. Server HTML must have one absolute canonical equal to the requested
address. When `languages` is supplied, each page declares its language and links to every configured
language. Alternate targets must belong to the census, match their HTML language and link back.
The optional `x-default` target only needs a valid page.

`robots.crawl` expects `allow` or `deny` from `robots.txt` for the selected agent. The reader combines
matching groups, falls back to `*`, and prefers the most specific rule with allow winning a tie.
This local audit still requests disallowed pages to check their markup. `robots.index` independently
expects either `allow` (no applicable noindex) or `deny` (a noindex in the header or markup).
Use `deny` for each restriction intentional on a development stand. The report distinguishes
`X-Robots-Tag` from generic and agent-specific meta directives.

| Optional limit | Default | Scope |
| --- | ---: | --- |
| `concurrency` | 4 | In-flight page workers |
| `requestsPerSecond` | 10 | Spaced request starts, including metadata and redirects |
| `maxTargets` | 50000 | Unique addresses including maps, robots and redirect targets |
| `maxDepth` | 5 | Nested index edges below the entry sitemap |
| `maxRedirects` | 5 | Hops after the original request |
| `maxBytes` | 8388608 | Per body, enforced on both encoded and decoded bytes |
| `requestTimeoutMs` | 10000 | One GET through body read and decoding |
| `timeoutMs` | 7200000 | One traversal including waits and stability checks |

`ttfbMs` measures each GET from dispatch to receipt of response headers. Queue waits, transfer of the
remaining body, decompression and HTML parsing are outside this measurement. Page metrics describe
the final response. `wireBytes` counts encoded payload bytes without HTTP framing. `htmlBytes` counts
decoded HTML before text conversion. Identity, gzip, deflate and Brotli are supported. An unknown
measurement is `null`. An exceeded or unknown configured threshold fails the verification.

## Read and compare reports

```bash
./node_modules/.bin/devkit site compare previous.report.json candidate.report.json --json
```

`site-report/v1` and `site-comparison/v1` validate through `DevkitCliOutputSchemas.site` from
`stitchdevkit/cli`. Add `--json` to verification to print the complete report. The human summary names
up to 20 pages per failure category. Exit 2 indicates incorrect usage. Exit 1 indicates refusal or
verification failure. A successful comparison returns 0 even if a build failed its checks.

Comparison requires matching public origins, entry sitemap, crawler policy, languages, limits and
thresholds. It permits different build IDs, local bindings and expected inventories. Added and removed
URL keys are separate from changed rows with both observations and the fields that changed.

Reports and checkpoints store SHA-256 keys for URLs and languages, numeric observations, boolean
decisions and diagnostic codes. They omit response bodies, raw headers and raw locations.
To find a URL key locally, hash the UTF-8 bytes of `new URL(value).href` after XML entity decoding.
For a private JSON array of URLs, this command prints only the matching array index.
Replace `KEY` with the full reported digest.

```bash
bun --no-env-file -e 'const urls = await Bun.file("urls.json").json(); console.log(urls.findIndex(value => Bun.SHA256.hash(new URL(value).href, "hex") === "KEY"))'
```
