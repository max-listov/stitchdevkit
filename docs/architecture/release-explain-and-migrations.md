---
title: Release explain contract and consumer migrations
description: Versioned release-explain/v1 schema, structural plan diffing, semantic consumer test assertions and automatic mechanical migrations in consumer-update.
type: architecture
status: active
created: 2026-12-09
updated: 2026-12-10 12:58 +04:00
---

# Release explain contract and consumer migrations

Upgrading StitchDevKit across consumer repositories used to fail in two recurring places: consumer tests that asserted full JSON snapshots of `explain` output broke on every additive field, and routine repository updates required the same hand-applied edits (re-rendering materialised GritQL plugins, migrating deprecated lint declarations, aligning `.passport.json`, and removing boilerplate runner wrappers). This document defines the stable `release-explain/v1` contract, plan diffing, semantic plan assertions, and the mechanical migration pipeline run by `devkit consumer-update`.

## Versioned `release-explain/v1` schema

`explainReleaseProject`, `buildReleaseExplain`, and `devkit release explain [--json]` emit a validated `release-explain/v1` document defined in `packages/sdk/release/src/release/project-explain-schema.ts` and exported from `stitchdevkit/release`.

- **Producer contract (`ReleaseExplainSchema`):** validates `schema: 'release-explain/v1'`, top-level identity (`id`, `branch`, `environment`, `deploymentId`, `buildMode`, `buildSite`), declared `roles[]` (`id`, `kind`, `process`, `unit`, `executable`, `cwd`, `launcher`, `launcherArgs`, `args`, `portEnv`, `singleInstance`, `exclusiveResource`, `dependsOn`, `probes`, `stopTimeoutMs`, `outputs`), `components[]`, `universalGates`, `universalProbes`, `commands`, `componentCommands`, `processes[]`, `probes[]`, `routes[]`, `environmentNames`, `migrations`, `trafficSwitching`, optional `executionCapability`, and `nodeFacts` (either `{ resolvedOn: 'node', fields, ask }` offline or live `deployment-facts-read/v1` facts when `explain --node` queries the target node).
- **Forward-compatible reader (`ReleaseExplainReaderSchema` / `parseReleaseExplain`):** validates all required `release-explain/v1` fields while accepting unknown additive fields at top-level and nested sections (`roles`, `components`, `commands`, `componentCommands`, `processes`, `probes`, `routes`, `trafficSwitching`, `nodeFacts`), refusing incompatible major schema versions (such as `release-explain/v2`) and missing required structure.
- **Repository vs. node boundary:** offline `explain` omits node-answered fields (`NODE_ANSWERED_FIELDS`: `sshHost`, `repositoryRoot`, `runtimeRoot`, `environmentFile`, `productRelease.registryFile`) from the top level; `--node` attaches live answers under `nodeFacts`.

## Plan comparison (`diffReleaseExplain` and `explain --diff`)

`diffReleaseExplain(before, after)` compares two `release-explain/v1` documents and produces a validated `release-explain-diff/v1` report (`ReleaseExplainDiffSchema`) with `status: 'unchanged' | 'changed'`, `summary: { added, removed, changed }`, and field-level `changes[]` across `identity`, `roles`, `components`, `universalGates`, `universalProbes`, `commands`, `componentCommands`, `processes`, `probes`, `routes`, `trafficSwitching`, `environment`, `migrations`, and `nodeFacts`.

- Ephemeral host execution capabilities (`executionCapability`) and unknown additive fields are ignored so comparing plans across machines or across additive DevKit minor releases reports only real semantic changes.
- CLI usage:

```bash
devkit release explain --json > baseline.json
devkit release explain --diff baseline.json
devkit release explain --diff baseline.json --json
```

- Exit codes: `0` when `status === 'unchanged'`, `1` when `status === 'changed'` or the baseline file cannot be read/parsed, and `2` on invalid CLI arguments. `formatReleaseExplainDiff(diff)` renders section-grouped `+`, `-`, and `~` change lines.

## Semantic plan assertions (`assertReleasePlan` and `inspectReleasePlan`)

Instead of comparing full JSON snapshots with `toEqual`, consumer tests import `assertReleasePlan` (or the non-throwing `inspectReleasePlan`) from `stitchdevkit/release`.

```ts
import { assertReleasePlan, buildReleaseExplain } from 'stitchdevkit/release';
import { componentGraph, project } from '../scripts/release/project-config.ts';

assertReleasePlan(buildReleaseExplain({ project, componentGraph }), {
  id: 'example-suite',
  branch: 'main',
  roles: {
    api: { cwd: 'apps/api', portEnv: ['API_PORT'] },
    web: { cwd: 'apps/web' },
  },
  universalGates: ['lint'],
  commands: {
    install: { executable: 'bun' },
  },
  routes: {
    api: { targetId: 'api', pathPrefix: '/api', exposure: 'public' },
  },
  trafficSwitching: { strategy: 'zero-downtime', routes: ['api'] },
  environmentNames: { required: ['APP_SECRET', 'DATABASE_URL'] },
});
```

- Accepts any `release-explain/v1` object (for example from `buildReleaseExplain({ project, componentGraph })`) or JSON string (for example from `devkit explain --json`), including payloads carrying additive future fields.
- Additive fields never cause false failures; deleting or changing an expected role, component, universal gate, gate/build command, probe, route, traffic-switching strategy, environment name, or migration adapter fails immediately with the exact dotted path and expected vs. actual values.

## Automatic mechanical migrations in `devkit consumer-update`

`runConsumerMechanicalMigrations` (`packages/sdk/src/consumer-update/mechanical-migrations.ts`, exported from `stitchdevkit`) runs safe, idempotent, AST-verified migrations during both `devkit consumer-update` (public npm and signed origin-suite paths) and maintainer `--dry-run` previews (`scripts/consumer-update.ts`). Every run records structured `appliedMigrations[]` entries (`ConsumerMechanicalMigrationSchema` with `id`, `status: 'applied' | 'planned' | 'warning'`, `files`, and `detail`) and supports read-only preview via `--check` / `--dry-run`.

| Migration ID | What it automates | Safety & negative-control boundary |
|---|---|---|
| `align-passport` | Removes retired `.passport.json` keys (such as `rules.fieldOrder`), removes entries of `rules.headerFields` and `rules.requiredFields` that repeat the suite, and aligns owed vocabulary declarations via `planPassportMigration`. | Unparseable or unsupported passports are never mutated and emit `status: 'warning'`. |
| `migrate-lint-to-universal-gates` | Validates the release declaration with `Bun.Transpiler`, moves `application.scripts.lint` into `application.universalGates` (creating or appending without duplicates), and re-validates the rewritten source before writing. | Syntax errors or non-static expressions leave the declaration untouched with `status: 'warning'`. |
| `retire-boilerplate-release-runner` | Detects pure boilerplate `scripts/release/runner.ts` wrappers via syntax and token-grammar classification, rewrites root `package.json` script invocations to `devkit`, and removes the redundant wrapper. | Any custom imports, extra statements, extra options, `releaseDeployConfig` exports, symlinks, or invalid `package.json` preserve `runner.ts` untouched with `status: 'warning'`. |
| `rerender-quality-plugins` | Re-renders materialised `.devkit/plugins/*.grit` files and `restricted-imports.json` against the installed quality policy templates and deletes stale local copies of package-owned rules. | Missing or invalid quality declarations leave files untouched with `status: 'warning'`. |

Running `devkit consumer-update` a second time on an already-migrated repository performs zero file writes and reports `appliedMigrations: []`.
