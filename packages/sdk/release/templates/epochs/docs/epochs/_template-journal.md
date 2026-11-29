---
title: Observation epoch {{epochId}}
description: "The journal of continuous observation of {{subject}} since {{date}}: slices on a {{cadence}} cadence, the epoch's releases and its findings."
status: active
epochId: "{{epochId}}"
startedAt: "{{startedAt}}"
releaseSha: "{{releaseSha}}"
auditNotBefore: "{{auditNotBefore}}"
cadence: "{{cadence}}"
scope: "{{scope}}"
---

# Epoch `{{epochId}}`

## Header

| | |
|---|---|
| epochId | `{{epochId}}` |
| subject | `{{subject}}` |
| started | `{{startedAt}}` |
| SHA at start | `{{releaseSha}}` |
| boundary | `{{scope}}` (`logical-boundary` — a boundary that removes no logs, `project-logs` — the project logs were physically reset) |
| opened by | {{openedBy}} |
| closed by | — |
| slice cadence | `{{cadence}}` |
| first slice not before | `{{auditNotBefore}}` |
| previous epoch | {{previousEpochId}} |

## Epoch releases

| SHA | activated | summary |
|---|---|---|
| `{{releaseSha}}` | `{{releaseActivatedAt}}` | the release that served traffic when the epoch opened |

## Slices

Slices are appended below in the format of `_template-slice.md`; the rules are in `README.md`.
When closing the epoch, set `status: closed`, fill `closed by` above, append `## Epoch summary`, and record the closing participant in frontmatter with `devkit-quality stamp --participant '{"role":"edited","event":"close",...}'`.
