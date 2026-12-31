---
title: Quality adoption
description: How a consumer connects the Biome preset, GritQL plugins, semantic policy and the in-place check of StitchDevKit Quality.
type: architecture
status: active
created: 2026-08-09
updated: 2026-12-30 19:20 +04:00
---

# Quality adoption

`stitchdevkit/quality` provides four independent layers: the base Biome preset,
the optional Tailwind parser preset, exported GritQL plugins and the semantic CLI.
The consumer chooses the technology-specific parts explicitly; the package does not know its layout.

## Installation boundary

Quality is installed from the immutable DevKit suite artifact into the consumer's root package.
The exact `file:` spec and the signed release record belong to receipt schema 6 and are updated by the
shared suite updater. `stitchdevkit` is part of the same suite and serves
evidence/accountability.

`@biomejs/biome` is declared a peer dependency, but an **optional** one, and the difference here is not
cosmetic: Bun installs a required peer regardless of whether the consumer asked for it
or not. Quality does not import Biome in any source — the package ships the config and
GritQL plugins that Biome *reads* — so making it required added 131 MB to the
installation of every consumer that does not use the linter. Measured on a docs-only
repository: 153 MB of `node_modules` before, 22 MB after.

The range nevertheless remained declared, and that is the only thing the peer exists for
here: a consumer that has Biome is still obliged to keep a
compatible version. A consumer that uses the Biome layer declares
`@biomejs/biome` in its own `devDependencies` itself — it does so anyway, because
`biome check` is called by its own `lint` script.

The initial transition from the old package identity is performed by a consumer-owned cutover task.
DevKit contains no alias or source-rewrite compatibility path.

## Biome configuration

`devkit quality connect` writes everything this section describes; read it to know what was written.

Both shared presets accept any Biome 2.6 patch (peer `~2.6.2`) and are checked on the latest one.
They and the materialized `restricted-imports.json` do not declare `$schema`: the project's Biome
reads them through `extends`, and the schema URL of a particular release would print a version mismatch
on every following patch (`a-preset-follows-the-projects-biome.test.ts`). The gate stage
`biome:latest` compares the registry's `latest` with the version the presets are checked on: a new patch is
a refusal with the update command, a new minor is a refusal until the presets are deliberately carried
over. The presets enable `markdown.parser.frontmatter: true` and disable the Markdown formatter through
`markdown.formatter.enabled: false`. Documents keep the author's table whitespace,
paragraph breaks, YAML metadata and the examples inside fenced blocks. Markdown lint works
independently of formatting; formatting of TypeScript and other sources is enabled.
The packed consumer checks full byte equality of Markdown after a repeated check/fix
in strict and core, a separate Markdown lint refusal and TypeScript formatting.
With the formatter explicitly enabled, the parser without frontmatter serves as a negative control
of metadata preservation.

The consumer extends the base preset and registers only the plugins it needs:

```json
{
  "$schema": "https://biomejs.dev/schemas/2.6.12/schema.json",
  "extends": [
    "stitchdevkit/quality/biome",
    "./.devkit/plugins/restricted-imports.json"
  ],
  "plugins": [
    "stitchdevkit/quality/plugins/no-type-assertions",
    "stitchdevkit/quality/plugins/no-inline-contract-schema"
  ]
}
```

`restricted-imports.json` is materialized beside the plugins by the same
`devkit quality plugins` and is the second half of one policy.
A ban on a raw dependency cannot be expressed by a plugin: a GritQL snippet matches the
exact form **and the exact arity**: `export { $a, $b } from $source`
sees a re-export of exactly two names — so
`export { A as B, C } from '<package>'` slipped past the rule that exists
precisely for it. Biome's native rule recognizes the specifier, not the syntax,
and covers all forms and any number of names; the directory boundary is carried by an `override`
for each declared boundary, listing the packages this boundary does **not**
exempt. `require()` stays with the plugin: the native rule does not see it.

The repository's own ban is declared in `rules.boundaries.restrictedImports`
(`group`, `message`, `except`), not as an `override` with `noRestrictedImports` in `biome.json`: Biome
replaces a rule's options at the last matching override, and such an override would erase the bans on
raw packages in its files. The declared ban is materialized into every override together with
the others; `devkit quality policy` refuses with `restricted-imports-overridden` if
the own configuration still sets `noRestrictedImports`.

A configuration without this extension is a policy that forbids nothing, and
`devkit quality policy` refuses by name.

A Tailwind consumer adds a second extension:

```json
{
  "extends": [
    "stitchdevkit/quality/biome",
    "stitchdevkit/quality/biome-tailwind"
  ]
}
```

The Tailwind preset enables only parser directives. It does not enable sorting of utility
classes and does not change JSX by itself.

### The project declares the boundaries; the library does not guess them

The shipped rules **contain no consumer paths**. All path-bound exceptions come from
its typed declaration; a generic plugin knows only capabilities and import-bound runtimes.
Extending a library path allowlist for the sake of one project would exempt a directory of the same name
in all the others, so there is no such allowlist.

Biome has no native way to restrict a plugin to paths — it ignores `overrides[].plugins`
(verified). So the boundary declaration is applied by **materializing** rules with
parameters, not by reading it during lint:

```json
// .passport.json at the project root
{
  "schemaVersion": 1,
  "identity": { "repositoryId": "owner/example" },
  "rules": {
    "deferred": {
      "no-raw-ui-primitives.grit": "no shared Button/Input yet; filed in docs/backlog"
    },
    "scan": { "roots": ["packages/backend/src", "packages/frontend"] },
    "boundaries": {
      "uiPrimitives": ["packages/ui", "src/components/ui"],
      "mcpAdapter": ["src/adapters/mcp"],
      "mcpClientAdapter": ["test/adapters/mcp"],
      "mcpAppsAdapter": ["src/widgets/mcp"],
      "apiPathPrefix": "/api"
    }
  }
}
```

```bash
devkit quality plugins .devkit/plugins   # materialize the rules for the declaration
devkit quality policy biome.json        # prove that the policy is enabled and untouched
```

`biome.json` extends the preset and lists **all** rules: the parameterized ones materialized in
`.devkit/plugins`, the others by their path inside `node_modules/stitchdevkit/quality/plugins/`; the
materialized files are committed. A boundary the project does not have is declared as an empty list (or
`null` for `apiPathPrefix`) — then the corresponding clause is not materialized at all: an empty
alternation in a regex would match everything and silently switch the rule off, and an invented
API prefix is a guess again.

**The rule set is declared by exceptions.** Every rule of the package applies by default; in `rules.deferred`
the project names only what it has not yet adopted, with a **mandatory reason**. An unknown name in `deferred`
is an error, because a typo would switch a rule off just as quietly. A deferred rule is not materialized and
not connected in `biome.json`: an attempt to list it there is an error with the name; the configuration and
the declaration have no right to contradict each other. What is deferred is printed by the `policy` and
`check` commands: a green gate means "what was adopted was executed", and it is visible exactly what it did
not cover.

MCP boundaries are split by authority: `mcpAdapter` allows the raw v2 server and the legacy SDK,
`mcpClientAdapter` explicit client/test adapters, and `mcpAppsAdapter` browser/widget
integration with `@modelcontextprotocol/ext-apps`. Missing new fields are read as empty
allowlists: an old consumer gets no accidental permission, and a raw import stays fail-closed.
The directory match is exact-segment; a neighbouring `mcp-extra` does not inherit the boundary.

A boundary value names a **path**, not necessarily a directory: both the path itself and everything
under it are materialized, so a file exempts exactly itself, and a directory all its content. Previously
only "under it" was emitted, that is, the value was always read as a directory, and a path to a file gave
a glob asking for entries *inside* the file: nothing matched, and there was no refusal at any step —
materialization succeeded, `policy` confirmed activity, and the rule forbade the import in exactly the
file the exception was written for. Both sides of the text looked true. What exactly the value named
cannot be derived from the string (a directory may have a dot, a file may not), so both forms
are emitted rather than one chosen by the extension.

There is now one override per **declared path**, not per boundary. Per boundary, the fixed order
`mcpAdapter → mcpClientAdapter → mcpAppsAdapter` became semantics nobody had
declared: a directory named by two boundaries gave two overrides with the same `includes`, and Biome
on a match replaces the rule's options whole rather than merging them. The boundary that stood
later won, the first one's exception vanished without a message, and a directory that legitimately needs
both the server and the client raw package could not be declared. Per path such a collision is impossible
by construction: a path occurs once, and its override carries the union of all boundaries that named it,
plus all boundaries that named a path covering it. Wider paths are emitted first, so the
override Biome applies last is the one that already holds the union.

The choice of the set belongs to the project: without an explicit entry it would be expressed by the silent
absence of a line in `biome.json`, where nobody sees it. So the rule set is mandatory, and the project
honestly says "not adopted yet" with an explicit entry in `policy`.

`policy` checks three things: the preset is extended, every **adopted** rule is listed, and
every materialized file matches byte for byte what the template gives for the current
declaration.
Editing a generated rule by hand is an error with the file name. The command must stand in the
gate: **a green lint does not by itself prove that the rules were executed** — a typo in a plugin path is
enough, and Biome will run silently and cleanly.

### AI provider boundary (`rules.aiProviders`)

Projects that call AI or media models declare their single AI gateway directory in `.passport.json`
under `rules.aiProviders`:

```json
{
  "schemaVersion": 1,
  "identity": { "repositoryId": "owner/example" },
  "rules": {
    "biomeProfile": "strict",
    "scan": { "roots": ["src"] },
    "aiProviders": {
      "gatewayPaths": ["src/ai/**"],
      "allowDirectInTests": true
    }
  }
}
```

Then run `devkit quality connect` (or `devkit quality plugins`) to materialize the rules into
`restricted-imports.json` and `stitchkit-consumer-contract.grit`. Repositories that omit
`rules.aiProviders` are unaffected; enabling it activates three physical checks outside
`gatewayPaths`:

1. **Direct provider imports and `require()`:** blocks vendor SDKs (`openai`, `@anthropic-ai/sdk`,
   `@openrouter/*`, `@ai-sdk/*`, `@google/genai`, `@google/generative-ai`, `@mistralai/*`,
   `groq-sdk`, `cohere-ai`, `elevenlabs`, `@elevenlabs/*`, `replicate`, `@fal-ai/*`), StitchKit
   provider leaves (`stitchkit/ai/openrouter`, `stitchkit/agent-runtime/openrouter`,
   `stitchkit/agent-runtime/openai`, `stitchkit/agent-runtime/anthropic`,
   `stitchkit/agent-runtime/ai-sdk`, `stitchkit/voice/elevenlabs`, `stitchkit/voice/deepgram`, and
   sibling `stitchkit/ai/*` provider leaves), plus any project-declared `extraPackages`. Domain
   modules continue to import neutral capability contracts (`stitchkit/ai`,
   `stitchkit/agent-runtime`, `stitchkit/voice`, `stitchkit/spend`) or the project's own gateway
   port.
2. **Raw provider HTTP URLs:** blocks string and template literals containing `https?://` API
   endpoints for `openrouter.ai/api`, `api.openai.com/v1`, `api.anthropic.com/v1`,
   `api.elevenlabs.io/v1`, `api.replicate.com/v1`, `fal.run`, `generativelanguage.googleapis.com`,
   plus any `extraProviderUrls`. Non-API namespace keys (such as the OIDC JWT claim key
   `https://api.openai.com/auth`) are not flagged.
3. **Model-name capability heuristics:** blocks string/template literal substring checks
   (`includes`, `startsWith`, `endsWith`) on singular model receivers (`model`, `modelId`,
   `modelName`, `*.model`, `model.toLowerCase()`, etc.) when the argument sniffs a provider, model
   family, or capability token (`gpt`, `claude`, `sonnet`, `opus`, `haiku`, `gemini`, `whisper`,
   `tts`, `stt`, `elevenlabs`, `mistral`, `llama`, `qwen`, `deepseek`, `grok`, `reasoning`,
   `thinking`, `vision`, `mini`, `pro`, `flash`, `o1`/`o3`/`o4`, etc.). Format delimiter checks
   (`'/'`, `'<'`), neutral UI labels (`'Default'`), billing markers (`'-free'`), variable search
   queries, and plural array membership checks (`models.includes(...)`) are untouched. Legitimate
   provider-token parsing outside the gateway can still be suppressed line-by-line with
   `// biome-ignore lint/plugin: <reason>`.

`gatewayPaths` rejects empty lists, root/global wildcards (`**`, `.`), absolute paths and `..`
traversal so a misconfiguration cannot silently disable the gate. Setting `allowDirectInTests: true`
lifts only the AI provider checks in test and test-helper files (`*.test.*`, `*.spec.*`,
`*.test-support.*`, `*.fixture.*`, `__tests__/**`, `test/**`, `tests/**`) while preserving MCP and
product-code boundaries. Directories or files declared in `rules.scan.outside` are automatically
exempted from `rules.aiProviders` checks in both `restricted-imports.json` and
`stitchkit-consumer-contract.grit`, so frozen or archival folders excluded from scanning do not need
to be listed in `gatewayPaths`.

### What `no-native-inline-style` catches

The rule catches **an object literal all of whose values are static**: a string or
numeric literal, a negative number, a template without substitutions, or a choice between such
values. Exactly what is expressed by a class or a token:

```tsx
❌ <div style={{ top: 57, bottom: 0 }} />                    // top-[57px] bottom-0
❌ <div style={{ textShadow: '0 0 60px rgba(0,0,0,.5)' }} />
❌ <div style={{ cursor: visible ? 'auto' : 'none' }} />     // two classes through cn
❌ <div style={{ position: 'absolute', top: 0, zIndex: 40 }} />
```

Everything else is not debt but passing through a foreign runtime, and the rule does not touch it:

```tsx
✅ <div style={floatingStyles} />                  // a position from Floating UI
✅ <div style={style} />                           // a dnd-kit transform
✅ <div style={{ ...style, zIndex: z }} />
✅ <div style={{ width: size, height: size }} />
✅ <div style={{ width: `${size}px` }} />
✅ <div style={{ minHeight, maxHeight: 120 }} />   // one computed value makes the object runtime
```

The criterion is this because a diagnostic must have an answer that can be carried out. There is no class
for a position Floating UI computed — the only possible answer would be a
wrapper returning the argument as is. A rule answered by a ritual devalues the
neighbouring ones.

The properties are still not enumerated, and a second property in the object does not remove the
match — both former holes are closed.

**Matching goes by the tree, not by the text.** The attribute and the wrappers (`dynamicStyle`,
`motionStyle`) are matched structurally. The previous version read the attribute's source text
with a regex, and `.` does not match a newline — so an attribute the formatter had split across
lines was **not considered by the rule at all**: coverage followed the line width, a fourth
property silently removed the check, and the answer to "how do I silence this" became
"reformat". Measured on three consumer trees after the fix: two of them had been
checked hardly at all (0 → 19 and 1 → 14 findings), the third by a third (23 → 77). The numbers are
previously invisible debt, not a tightening of the policy.

**Consumer-distributed UI boundary.** A package that travels into a consumer application and cannot
depend on its CSS pipeline is declared whole in `boundaries.uiPrimitives`. The library does not guess the
package's name and location; an extension of its tree automatically stays inside the already
declared capability boundary.

**The Satori boundary (`next/og` / `@vercel/og`).** A module that constructs an
`ImageResponse` is rendered by Satori, not by a browser: there is neither a stylesheet nor a
Tailwind pipeline there, an inline style is the only available expression, and that is exactly what
stands in the official Next.js examples. So the rule does not check such a module at all —
the boundary is a module one, not per particular element: an OG route does not hand markup to a
browser, so its helper components belong to the same tree. The sign is
an import from `next/og` or `@vercel/og` in this same module, not a consumer path: a path would make the
exception a local secret, and the next project would rediscover the same false diagnostic.
An ordinary React module at the same path is checked as always.

**The terminal UI boundary (`@opentui/*`).** A terminal interface rendered with OpenTUI has no
browser DOM and no CSS or Tailwind pipeline: layout passes through `style` objects on elements such
as `<box>`, and interactive elements such as `<input>`, `<select>` and `<textarea>` are terminal
primitives rather than raw HTML controls. Both `no-native-inline-style` and `no-raw-ui-primitives`
exempt a module that imports `@opentui` or `@opentui/*` (including `import type` and multiline
imports), while an ordinary web module at the same path stays checked by both rules.

A module may choose the terminal without importing it: by `jsxImportSource` in `tsconfig.json` or by a
`/** @jsxImportSource @opentui/react */` comment on its first line. A Biome plugin sees neither. So
`no-native-inline-style` judges the elements of HTML and the drawn ones of SVG by name, and a `<box>` is not
one of them in any file. What is left is `<input>`, `<select>` and `<textarea>` in a module that imports nothing
of `@opentui`: such a module adds a type import, or its folder is declared in `boundaries.uiPrimitives`.

### Wrappers for mixed literals

The rule lets a mixed object (`{ minHeight, maxHeight: 120 }`) through: some of the values
are computed, and separating them is the author's job, not the linter's. When a consumer wants to mark
such an exit from the design system explicitly, it uses one of two wrappers it
**declares itself**:

```ts
/** Explicit boundary for runtime-computed layout values that cannot be Tailwind classes. */
export function dynamicStyle(style: CSSProperties): CSSProperties {
  return style;
}

export function motionStyle(style: MotionStyle): MotionStyle {
  return style;
}
```

Both return the argument as is: their job is not transformation but marking intent in
the code. The names are fixed, because the rule recognizes an explicit exit by them — a wrapper
removes the match even where all values are static:

```tsx
✅ <div style={dynamicStyle({ minHeight, maxHeight: 120 })} />   // marked deliberately
✅ <div style={{ minHeight, maxHeight: 120 }} />                 // not a violation anyway
❌ <div style={{ minHeight: 40, maxHeight: 120 }} />             // both values are literals
```

The wrapper stopped being mandatory for passing through a foreign runtime: the rule no longer looks
there. It remained an author's tool, not a way to silence the diagnostic.

Import-bound runtimes like Satori, React Email and OpenTUI are recognized by the import, and
project-owned UI primitive roots by `boundaries.uiPrimitives`. A generic rule contains no particular
directory names.

The consumer-owned `biome.json` keeps source includes, technology domains and narrow
path-based overrides. Shared rules are not copied. Public package barrels and real
external adapter boundaries may get a targeted override with an explainable scope;
feature code does not get an exception by project name.

StitchDevKit itself passes the same Biome/GritQL circuit as consumers. The root includes
exclude only build outputs (`dist/` at the root and `packages/*/dist/`), not the package
`packages/sdk/src`: the name of a production package must not turn into a blind spot by a glob
coincidence. A repository regression runs the public Biome engine on this package and
requires one actually processed, not skipped source file; parser fixtures separately
prove multiline assertions, `satisfies` and type predicates.

`.devkit/**` is excluded by the preset from the formatter, linter and assists: the receipt and evidence are
machine-owned state, not formattable application source.

## A breaking change is measured before the tag

**A change counts as breaking if after it a consumer's green gate turns red
without a single edit to its code.** This includes: a change of a rule's behaviour, a requirement of a new
declaration, a tightening of an existing check. A version change is not breaking by
itself; the effect decides, not the number.

**The "before/after" numbers for every consumer tree lie in the task before the tag, not after the
release.** This is not a wish: a mandatory rule set stops a project with findings, and the radius is visible
only by a run over its tree. The same run made before the tag shows the figures while the mandate can still
be changed. No separate tool was needed for this: Biome's rules are run over a foreign
tree by an existing path — with one's own project's configuration by an absolute path. The semantic
scan cannot do that: it takes the current directory as its root, so for it the measurement is made from
inside the consumer's tree.

⚠️ **A measurement pitfall.** The run is made from the root of one's own
project with the existing configuration. Pointing at the configuration by a relative path from a
directory where it does not exist gives Biome an honest error — but `grep` over the output counts matches,
and a failed command has as many of them as a clean run, and the measurement gives false zeros. What must be
checked is the exit code, not the number of lines in the output.

## Semantic policy

The CLI is run on explicit source roots:

```bash
devkit quality packages/backend/src packages/frontend
```

A parser failure and blocking findings return non-zero. Review findings are printed
separately and are not masked as blocking. The policy checks constructs that cannot be
reliably expressed by one Biome rule, including silent catches and typed empty domain defaults;
ordinary option bags are not classified as domain defaults.

`domain-empty-default` does not check test files (`*.test.*`, `*.spec.*` and everything under
`__tests__/`) or modules that exist for tests (`*.test-support.*`, `*.fixture.*`, `testing-*.*`,
and everything under `testing/`, `fixtures/`, `test-support/`, `__fixtures__/`, `__mocks__/`,
read relative to the scan's root). There an empty default is the fixture itself:
`offer(overrides: Partial<Offer> = {})` means "the base fixture without changes". Otherwise the
consumer's list of warnings consists of such factories, and a real finding in production code
drowns in it. `silent-catch` checks test files too.

The rule does not name an empty default the declared type already says is a whole value of it.
For `= {}` that is a type none of whose members is required: `Partial<…>`, a literal of optional
members or index signatures, `Record` over an index key (`string`, `number`, `symbol`,
`PropertyKey`), their intersections and `Readonly<…>` of them, a member read by its key
(`FeedPage['sets']`), and a named type read through its declaration — in the same file, in the
relative module that declares or re-exports it, or in a package of the same workspace (a specifier
that resolves, through the package's link, to a `.ts` source outside every `node_modules`) — whose
members and bases are all optional. A required member anywhere in it is named; so is `Record` over
literal keys, which requires each of them. For `= []` it is any array type (`T[]`, `readonly T[]`,
`Array<T>`, `ReadonlyArray<T>`, an alias of one, a union holding one): an array type cannot require
an element, so the empty list is its value for "none".

A type the scan cannot read — a schema's inferred type (`z.output<typeof Input>`), a package
installed from a registry, a path alias — is neither a finding nor clean: the rule does not know.
Such a line is said in one line beside the findings, `ℹ️ semantic quality: N line(s) not checked,
their type is not readable here (domain-empty-default N)`, and carried in the verdict as
`uncheckedFindings`; it never counts among the findings for review. Measured in a consumer: after
the readable types were settled, twenty-one of its last twenty-six lines were `z.output<…>` of a
workspace schema, none hiding a field.

**Which files enter the scan and the `policyInputDigest` is a contract.** Inside a git tree
the list of sources is what git is ready to give: `git ls-files --cached --others
--exclude-standard` under each scan root (`.ts`/`.tsx`, except `.d.ts`), minus the directories
`node_modules, dist, build, .next, generated` in any path segment. Gitignored directories
are not included by construction — so the digest on a developer's machine and on a release candidate
are equal for the same tree: a candidate cannot contain a file git does not
give. A local dev artifact (one's own `distDir`, a tool cache) must be in `.gitignore` —
then it is invisible to the digest. Outside a git tree a disk walk with the
skip list above applies.

### Import boundary — phantom dependencies

`devkit quality imports <roots...>` checks that every bare import of a file is declared in the
manifest chain of its boundary — the file's own `package.json` or any ancestor upwards
up to and including the workspace root (a hoisted root dependency is installable by construction).
Declarations in `dependencies`, `devDependencies`, `peerDependencies`,
`optionalDependencies` satisfy it; the names of the repository's workspace packages always satisfy it.
Not counted as packages: relative imports, `node:*`/`bun:*` and builtin modules. A `#name` is an
internal name of the package: the `imports` field of the nearest `package.json` declares it, exactly or by
a `*` pattern, and no manifest above it counts. When it leads to a package, that package is declared too. A subpath
(`pkg/sub`) reduces to the package name. Caught are a static import, `export … from`,
`import type`, a dynamic `import('pkg')` and `require('pkg')` with a string literal;
a computed specifier is skipped. The list of files is the same git path as for the
semantic scan. Versions are not checked — the lockfile guards them; nothing is
fixed automatically. A non-zero exit code on the first violation with the address
`file:line → package, not declared in <manifest>`.

Origin: a test in `scripts/` imported `next`, which the boundary does not declare;
a local install hoisted a working copy, a fresh production install laid out the tree differently —
a failure only in the release.

**TypeScript aliases.** A bare specifier is not necessarily a package: `@/config` and
`@board/_hooks` are declared in `compilerOptions.paths`. The guard reads the nearest
`tsconfig.json`/`jsconfig.json` upwards from the file, applies the `extends` chain (a string and an
array; inherited `paths` resolve relative to the config that declared them),
takes `baseUrl` into account. The substitution base is `baseUrl` if set, otherwise the directory of the
config with `paths` (under `moduleResolution: bundler` aliases usually come without `baseUrl`). Among the
patterns an exact match takes priority over a wildcard; among wildcards the longest prefix wins.
A match counts only if the target exists on disk — otherwise a catch-all `"*": ["./src/*"]`
would switch the guard off entirely. A specifier that hit a concrete alias with a missing target
is skipped silently: that is a diagnostic for the typecheck gate, not a phantom dependency.
Ignoring everything that starts with `@` is forbidden — real scoped packages live there.

**Type-only import.** `import type` / `export type` at the declaration level is also satisfied
by a types package (`react` → `@types/react`, `@scope/pkg` → `@types/scope__pkg`): at
runtime such an import does not exist, so it cannot be a phantom. An inline
`import { type X } from 'pkg'` is still emitted by the import statement and stays
a runtime edge.

Both forms are defects of the guard's first version, found on real consumers: it did not read
configs at all and on a Next project produced 1279 false findings against three real ones.

The public consumer gate combines both layers in one command:

```json
{
  "scripts": {
    "lint": "biome check --error-on-warnings . && devkit quality packages/backend/src packages/frontend"
  }
}
```

## Checking in place, without a report

Quality is checked where it is asked for, and stores nothing. The committed report
(`.devkit/quality.json`) and the command that wrote it (`devkit quality update`) are removed: the report
was a derived file that went stale with every edit, changed in half of the project's commits and
required a separate materialization before a release. The report and its script are removed
by hand: `rm .devkit/quality.json` and `bun pm pkg delete 'scripts.quality:update'`.

`devkit quality check` is the whole check in one command. The composition is declared by
`.passport.json`, not by a script:

| Step | What it judges | Where the composition comes from |
|---|---|---|
| `policy` | Biome connects the preset and every rule of the package, nothing is changed or excluded from the product; a repository that declares no profile is refused, one that declines it with a reason is passed over | `rules.biomeProfile` or `rules.noBiomeProfile`, `rules.deferred`, `rules.boundaries` |
| `biome` | the project's Biome over its tree (run from the project's installation) | the project's `biome.json`; owed with a declared profile |
| `declared source` | every folder with TypeScript is under a scan root, or is left out with a reason | `rules.scan.roots`, `rules.scan.outside` |
| `semantic scan` | blocking findings of the semantic rules | `rules.scan.roots` (mandatory; without them the refusal names the line to add) |
| `import boundary` | every bare import is declared | the dependencies of the project's packages |
| `owner leaks` | no real OS home paths (`owner-home-path`) or personal/private terms (`private-name`) in public/client source | default on non-`own-private` repos; auto-discovers `$XDG_CONFIG_HOME/devkit/private-names.txt` (`$HOME/.config/devkit/private-names.txt`) and paired `own-private` workspace dictionary (`rules.privateNames` or `.devkit/private-names.txt`), or `--private-names` / `DEVKIT_PRIVATE_NAMES` |
| `evidence` | every `<docs>/evidence/<task>/` carries `evidence.json` (`version: 3`) with a matching backlog task and no legacy `<docs>/proof-of-work/` exists | `layout.documentationRoots` and `layout.backlogRoots` (defaults to `docs` and `docs/backlog`) |
| `backlog` | the backlog contract | only if `layout.backlogRoots` is declared |

Every step prints a line with its outcome; the first refusal names the step, and every step passed over is
named with the reason (`skipped: backlog — layout.backlogRoots is not declared`). The same findings are returned
by `evaluateQuality({ root })` (`stitchdevkit/quality`): the same scan and the same verdict without the CLI,
by `rules.scan.roots`.

### Every folder with source is declared

The semantic scan and the TypeScript coverage read `rules.scan.roots` and nothing else. So a folder nobody added was
green in every check while the editor showed it red. The `declared source` step compares the TypeScript Git sees
(tracked, or new and not ignored) with the declaration and names each folder it does not reach:

```text
tools: 10 TypeScript file(s) outside rules.scan.roots, so no check reads them (tools/a.ts, …); add the folder to
rules.scan.roots of .passport.json, or to rules.scan.outside with the reason
```

A folder left out on purpose is declared with its reason:

```json
"scan": {
  "roots": ["src", "tests"],
  "outside": [{ "path": "docs/measurements", "reason": "recorded experiments, kept as they ran" }]
}
```

- One line stands for one undeclared part of the tree, by the deepest folder that holds all its files: `docs/measurements`
  when nothing else in `docs` is TypeScript.
- Single files in the repository root, or in a folder that holds a scan root, are named and not refused. They are mostly
  the configs of tools (`devkit.dev.ts`, `prisma.config.ts`). Such a file can be a scan root itself.
- `.d.ts` files and the folders `node_modules`, `dist`, `build`, `.next` and `generated` are not source here.
- An `outside` entry that leaves out no TypeScript is refused, so an old exception does not hide a new folder.
- A new `outside` entry in the diff is a `filter-weakening-in-diff` warning for review, like a new `rules.deferred` one.
- DevKit before 0.334.0 reads `rules` strictly and rejects a passport with `outside`: update DevKit first.
- The step judges TypeScript only. A folder of plain JavaScript is not reported.
- A gate that reuses the Quality step runs it again when TypeScript appears in a folder nobody declared.

### The rules arrive in the package and are executed from there

`rules.adoption` is replaced by `rules.deferred: { rule: reason }`: **every rule of the package applies by
default**, and the project names only what it cannot yet adopt, and the reason. A rule the project neither
declared deferred nor connected is a `policy` refusal. The former `rules.adoption` entry is not
read: it is an unknown `rules` key.

There are almost no copies of rules in the project. The Biome configuration refers to
`./node_modules/stitchdevkit/quality/plugins/<rule>.grit`; only the
parameterized rules (the templates contain the markers `%%boundary:` / `%%block:`) and
`restricted-imports.json` are materialized into `.devkit/plugins`.
So a package upgrade moves the executed rules by itself: nothing can remain from the previous version
except the materialized ones. They are checked like this: a divergence from what the package produces from
the passport refuses `policy` and names the command.

```
Materialised policy in .devkit/plugins is not what stitchdevkit/quality X.Y.Z produces
from .passport.json: no-native-inline-style.grit. The linter is running rules from another
suite, so this check would grade a policy nobody installed.
Run: devkit quality plugins .devkit/plugins
```

`devkit quality policy` finds values that repeat the Biome preset (the project repeated them just in
case and moved them after the preset by hand), and `policy --write` removes them, keeping the comments
(jsonc-parser). Measured on a project with a hundred and one repeats: the output of `biome check` before and
after is byte for byte the same.

A project that declares no profile is refused by `check`: no lint rule reads its code, and a green answer
without a word about it once passed for a checked repository in sixteen projects. Two ways out, both
named in the refusal. `devkit quality connect` connects the profile: it declares it in the passport, adds the
preset, every rule and `restricted-imports.json` to `biome.json`, and writes the parametrised rules; run
again after an upgrade, it adds the rules the new version brought. `rules.noBiomeProfile: "<reason>"`
declines it, and then `check` prints the reason beside the step it passed over. The doctor has a line of
its own for the same fact (`code-rules`).

The directory of the materialized rules is the one `restricted-imports.json` is extended from. A plugin of the
project's own may be listed from any directory: `quality plugins` writes and cleans only its own.

The boundary of responsibility for freshness disappeared together with the report: there is no file to update
in the same pass, no `materialization-required` and no `release:materialize`. The scan is executed on the
bytes that are released, because the gate executes it.

## Exported policy boundary

Public subpaths:

- `stitchdevkit/quality/biome` — the base preset;
- `stitchdevkit/quality/biome-tailwind` — the Tailwind parser extension;
- `stitchdevkit/quality/plugins/*` — individual GritQL rules;
- `stitchdevkit/quality` — the typed report API;
- `stitchdevkit/quality/passport` — the `.passport.json` reader, presentation assets, schemas and types;
- `stitchdevkit/project` — from a directory to its project, checkouts and declared face; `stitchdevkit/project/browser` — the schemas of that answer;
- `stitchdevkit/quality/policy` — reading repository content by declaration, import boundaries, virtual module contracts, requirements trace and raw artifact registries;
- `stitchdevkit/quality/backlog` — the backlog check, stamps, participant identity, relations, plan numbers and research contracts;
- `stitchdevkit/quality/backlog/browser` — browser-safe backlog, reference, vocabulary, participant, relation, passport and waiting-on contracts;
- `stitchdevkit/quality/requirements` — release requirements, conformance corpus and task-result proof contracts;
- `devkit quality` — the semantic CLI.

The declaration schema is published by one module: a consumer parses `.passport.json` with
the canon, not with its own copy.

## Evidence folder structure check (`devkit quality evidence`)

`devkit quality evidence [paths...]` verifies structural integrity of task evidence across all
declared documentation roots (`layout.documentationRoots`, defaulting to `docs`) and runs
automatically as a step of `devkit quality check`:

- every `<docs>/evidence/<task>/` subfolder must contain a regular `evidence.json` file that parses
  as a JSON object with numeric `"version": 3`;
- every `<docs>/evidence/<task>/` folder name must match a backlog task `<task>.md` in any
  canonical stage (`inbox`, `planned`, `in-progress`, `icebox`, `done`) of the corresponding backlog;
- the manifest follows the version 3 contract, names this task, and each of its shots is a file of
  its type within its limit;
- symlinks inside `<docs>/evidence/` and legacy `<docs>/proof-of-work/` directories are refused.

A path may also be a task: then what its evidence claims to prove is looked for in its acceptance
items. `devkit evidence` builds the manifest ([task-evidence.md](./task-evidence.md)). Repositories with no `evidence/` or `proof-of-work/` directories pass cleanly.

The package contains no consumer fixtures, names, paths, URLs or deployment topology.
Consumer parity and project-specific suppressions stay in the consumer repository.
