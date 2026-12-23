# Contributing

Thank you for your interest in contributing. Issues, bug reports and pull requests are welcome.

Repository-wide engineering rules and invariants are documented in [`CLAUDE.md`](./CLAUDE.md)
and [`AGENTS.md`](./AGENTS.md). Architecture specifications live under [`docs/architecture/`](./docs/architecture/).

## Prerequisites

- [Bun](https://bun.sh) `1.4.5` (pinned by `packageManager` in root `package.json`)
- Git
- [ShellCheck](https://www.shellcheck.net/) (required by the launcher and installer gates)

## Setup

```bash
git clone https://github.com/max-listov/stitchdevkit.git
cd stitchdevkit
bun install --frozen-lockfile
```

## Development workflow

Run every command from the repository root:

```bash
bun run check             # cold TypeScript typecheck across workspace packages, scripts, tests and examples
bun run lint              # Biome format, import order and project rules (warnings fail)
bun run lint:fix          # auto-fix formatting and safe lint rules
bun run docs:check        # verify architecture frontmatter, dates and relative links
bun test --isolate <file> # run a single test file in isolation
bun run test:workspaces   # run workspace and root tests without coverage floors
bun run gates             # full managed gate: format preflight, snapshot, check, lint, coverage floors and lanes
```

## Coding conventions

- **English here:** comments and documentation of this repository are written in English, which it declares for itself (`rules.proseScripts` of `.passport.json`, `test/prose-is-in-the-declared-script.test.ts`). Dictionaries and test samples may hold any language.
- **Explicit relative extensions:** import sibling modules by their exact filename on disk (`./module.ts`). `emitLibrary` rewrites relative specifiers to `.js` in both emitted JavaScript and `.d.ts` declarations.
- **No private data:** never commit consumer names, private hostnames, personal home paths, personal emails or session addresses. Use synthetic fixtures (`app-alpha`, `project-a`, `host-a`, `example-user`).
- **One source of truth:** only files declared in `packages/sdk/package.json` `exports` or `bin` may gather re-exports (`test/a-name-has-one-module-to-import-it-from.test.ts`).
- **Tests wait for facts:** wait on state transitions (`until`, process exit, signals) rather than sleeping for wall-clock guesses. Never mutate `process.env` inside a test worker.
- **Documentation stays in sync:** every new document under `docs/architecture/` must carry valid frontmatter and be indexed in [`README.md`](./README.md). Regenerate `llms.txt` with `bun run gen:llms` when public entrypoints or architecture docs change.

## Pull requests

- Keep changes focused on one clear concern.
- Add or update regression tests covering both positive and negative controls.
- Run `bun run check`, `bun run lint`, `bun run docs:check` and the affected tests before opening a PR.

## License

By contributing, you agree that your contributions are licensed under the project's [MIT License](./LICENSE).
