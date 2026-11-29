---
title: Epoch slice skeleton
description: The blank of a slice record; it is copied to the end of the Slices section of the active journal and filled in from the audit.
status: active
---

Copy the block below to the end of the journal's Slices section and replace everything in angle
brackets. The slice heading is the only machine-read line of the journal: it has exactly one
form, the timestamp is UTC in backticks, and the number continues the previous ones (1, 2, 3).

```markdown
### Slice N — <short name>, `YYYY-MM-DDTHH:MM:SSZ`

| | |
|---|---|
| window | `<from>` → `<to>` |
| epoch age | `<Nd Nh>` |
| active SHA | `<sha>`, live for `<Nd Nh>` |
| conducted by | `<harness> · <model> · <session> · <YYYY-MM-DD HH:MM +HH:MM>` |

#### Numbers

| signature or metric | previous slice | this slice | note |
|---|---:|---:|---|
| <name> | <number> | <number> | <what changed> |

#### Classification

- **Current incident** — happening right now, needs action: <signature, number, cause>.
- **Historical incident** — happened and stopped; named together with what stopped it: <...>.
- **Expected noise** — every signature with its number and cause, zero is written too: <...>.

#### Findings

- <what was found, root cause> → `<date>-<task>.md`
- Nothing to file: <why> (an empty list is said out loud too).

#### Difference from the previous slice

<what appeared, what disappeared, what grew or fell; for the first slice — "there is no previous slice">

#### Verdict

<one line>
```

The slice timestamp is the `generatedAt` moment of the `epoch context` output the slice was written
from: the next window then starts exactly where this one ended.
Record the conducting session in the journal frontmatter with `devkit-quality stamp --participant '{"role":"validated","event":"slice:N",...}' docs/epochs/<journal>.md`.
