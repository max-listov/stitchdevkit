<p align="center">
  <img src="./docs/brand/avatar.webp" alt="StitchDevKit — green felt plush toolbox mascot with a white-check shield" width="136" height="136" />
</p>

<h1 align="center">StitchDevKit</h1>

<p align="center">
  <strong>One repository passport. Zero drift across quality, queues and exact-SHA releases.</strong><br/>
  Built for Bun, TypeScript and autonomous coding agents.
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/License-MIT-16a34a?labelColor=18181b" alt="MIT license" /></a>
  <img src="https://img.shields.io/badge/Bun-1.4.5-fbf0df?labelColor=18181b&logo=bun&logoColor=fbf0df" alt="Bun 1.4.5" />
  <img src="https://img.shields.io/badge/Node-%E2%89%A524-339933?labelColor=18181b&logo=nodedotjs&logoColor=6cc24a" alt="Node >= 24" />
  <img src="https://img.shields.io/badge/TypeScript-strict-3178c6?labelColor=18181b&logo=typescript&logoColor=3178c6" alt="TypeScript strict" />
  <a href="./llms.txt"><img src="https://img.shields.io/badge/AI--Ready-llms.txt-0f766e?labelColor=18181b" alt="AI-Ready llms.txt" /></a>
  <img src="https://img.shields.io/badge/Entrypoints-49-0f766e?labelColor=18181b" alt="49 package entrypoints" />
</p>

<p align="center">
  <img src="./docs/brand/infographic-hero.webp" alt="One .passport.json drives quality policy, shared node queue, exact-SHA releases and live typed observation" width="100%" />
</p>

<p align="center">
  <em>One <code>.passport.json</code> binds Biome &amp; GritQL quality gates, a single-slot shared node queue, and immutable exact-SHA releases with probes and rollback.</em>
</p>

---

## Hand it to your coding agent

Built to be adopted straight from an AI session (Claude Code, Codex, Cursor, Antigravity). Paste this once into your agent:

```text
Adopt StitchDevKit in this repository: read https://raw.githubusercontent.com/max-listov/stitchdevkit/main/llms.txt, create .passport.json, route heavy scripts through devkit run --kind <kind>, and verify with devkit doctor --run-queue .
```

> [!TIP]
> **LLM-native by design:** [`llms.txt`](./llms.txt) maps all 49 entrypoints, 1 CLI and 65 architecture specs · [`AGENTS.md`](./AGENTS.md) & [`CLAUDE.md`](./CLAUDE.md) encode every invariant · `devkit doctor --json` returns machine-readable diagnostics.

---

## The Stitch ecosystem

<p align="center">
  <img src="./docs/brand/infographic-ecosystem.webp" alt="The Stitch Family: StitchKit (API Contracts), StitchWire (Node Mesh), StitchMux (Agent Sessions), and DevKit (Gates & Releases)" width="100%" />
</p>

<table>
  <thead>
    <tr>
      <th align="center" width="25%">
        <a href="https://github.com/max-listov/stitchkit">
          <img src="./docs/brand/stitchkit-mark.webp" alt="StitchKit" width="60" height="60" /><br/>
          StitchKit
        </a><br/>
        <sub>Contract-first SDK</sub>
      </th>
      <th align="center" width="25%">
        <a href="https://github.com/max-listov/stitchwire">
          <img src="./docs/brand/stitchwire-mark.webp" alt="StitchWire" width="60" height="60" /><br/>
          StitchWire
        </a><br/>
        <sub>Private node mesh</sub>
      </th>
      <th align="center" width="25%">
        <a href="https://github.com/max-listov/stitchmux">
          <img src="./docs/brand/stitchmux-mark.webp" alt="StitchMux" width="60" height="60" /><br/>
          StitchMux
        </a><br/>
        <sub>Agent control plane</sub>
      </th>
      <th align="center" width="25%">
        <a href="https://github.com/max-listov/stitchdevkit">
          <img src="./docs/brand/avatar.webp" alt="StitchDevKit" width="60" height="60" /><br/>
          StitchDevKit
        </a><br/>
        <sub>Quality &amp; release engine</sub>
      </th>
    </tr>
  </thead>
  <tbody>
    <tr>
      <td align="center"><sub>One API contract → HTTP, MCP, AI tools, CLI and client.</sub></td>
      <td align="center"><sub>Link build and runtime hosts over a private mesh.</sub></td>
      <td align="center"><sub>Run and coordinate coding-agent sessions across repos.</sub></td>
      <td align="center"><sub>Quality gates, shared node queues and exact-SHA releases.</sub></td>
    </tr>
  </tbody>
</table>

<p align="right"><sub>Architecture boundary: <a href="./docs/VISION.md"><code>docs/VISION.md</code></a></sub></p>

---

## Docs, backlog & releases

### Docs & backlog lifecycle

<p align="center">
  <img src="./docs/brand/infographic-backlog.webp" alt="Docs & Backlog Lifecycle: 1. Inbox → 2. Planned → 3. In Progress → 4. Done with verified proof" width="100%" />
</p>

<p align="center">
  <em>Tasks move through <code>inbox/</code> → <code>planned/</code> → <code>in-progress/</code> → <code>done/</code> as Markdown cards with typed frontmatter, append-only <code>participants</code> stamps and checked local links. <code>devkit quality backlog</code> refuses any closed card with open acceptance items, missing verification proof or a directory/status mismatch (<a href="./docs/architecture/backlog-contract.md">backlog contract</a>).</em>
</p>

### Exact-SHA release lifecycle

<p align="center">
  <img src="./docs/brand/infographic-release.webp" alt="Exact-SHA Release Lifecycle: 1. Build SHA → 2. Pre-Check → 3. Probe → 4. Cutover → 5. Receipt" width="100%" />
</p>

<p align="center">
  <em>Production never mutates a live checkout in place: DevKit builds an immutable artifact pinned to an exact Git SHA, runs type and migration safety pre-checks, verifies HTTP/MCP health probes before atomic cutover, and writes a durable rollback-ready receipt (<a href="./docs/architecture/release-engine.md">release engine</a>).</em>
</p>

### What StitchDevKit enforces

| Area | What StitchDevKit enforces |
|---|---|
| **Policy & lint** | One `.passport.json` + Biome 2.6 & GritQL rules across every repo |
| **Backlog & docs** | Typed `inbox → planned → in-progress → done` contracts, authorship stamps & link checks |
| **Shared queue** | One bounded node slot (`devkit run`) + cgroup v2 so parallel runs never OOM-crash |
| **Exact-SHA releases** | Immutable SHA builds, migration safety, HTTP/MCP probes, atomic cutover & rollback |
| **Browser bundles** | Dedicated zero-`node:` `/browser` & `/primitives` subpaths |
| **Live observation** | Typed `run-progress/v1` (`%`, stage, ETA) & durable verifiable receipts |

```mermaid
flowchart LR
  P[".passport.json<br/>Identity &amp; Policy"] --> Q["Quality Gates<br/>Biome · GritQL · Backlog"]
  Q --> A["Shared Node Queue<br/>One slot · cgroup v2 · Priority"]
  A --> R["Exact-SHA Release<br/>Probes · Atomic Cutover · Rollback"]
  R --> O["Live Observation<br/>Progress · Receipts · Epochs"]
```

---

## Install

```bash
bun add -D stitchdevkit
# or with npm / Node >= 24:
npm install --save-dev stitchdevkit
```

To have `devkit` as a command of your own, on macOS or Linux with glibc:

```bash
curl -fsSL https://github.com/max-listov/stitchdevkit/releases/latest/download/install.sh | sh
```

It needs neither Bun nor npm: the release has one program for your computer. The signature is checked against the key
below before anything is unpacked. `--version 0.334.0` takes one version, and
`sh ~/.local/share/stitchdevkit/program/install.sh --previous` returns to the one before
([installable-release.md](docs/architecture/installable-release.md#devkit-itself)).

### Release signing key

GitHub Release `SHA256SUMS` files are signed with Ed25519 (`SHA256SUMS.sig`) using the pinned release key (`keyId: stitchdevkit-release-2026-ed25519`):

```text
-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAOVrFh/nmG6zF3h77cA9CNVjP3Y96frJxSjaG4L5qd4w=
-----END PUBLIC KEY-----
```

- **Rotation policy:** Dual-signed overlap across at least one minor release before retiring a `keyId`; public key pins are published in `README.md` and in `stitchdevkit/product`.
- **Offline root key ring (`stitch-release-keys/v1`):** Releases can also ship a paired `release-keys.json` + `release-keys.json.sig` signed by an offline Ed25519 root key. Pass `--root-public-key <file>` to `devkit source --github-releases` to verify key expiry, revocation, repository binding and (on `devkit update` apply) an anti-rollback floor; see [`docs/architecture/publication.md`](docs/architecture/publication.md) for the full contract.

---

## Quick Start

### 1. Declare `.passport.json`

```json
{
  "schemaVersion": 1,
  "identity": {
    "repositoryId": "acme/my-app",
    "project": "my-app",
    "productName": "My App"
  },
  "rules": {
    "biomeProfile": "strict"
  }
}
```

### 2. Queue heavy scripts with `devkit run`

```json
{
  "scripts": {
    "gate": "devkit run --label my-app-gate --kind gate -- bun run gate:raw",
    "test": "devkit run --label my-app-test --kind test -- bun test",
    "build": "devkit run --label my-app-build --kind build -- bun run build:raw"
  }
}
```

```bash
devkit doctor --run-queue .   # verify queue wiring and .passport.json alignment
devkit quality check .        # run Biome, boundary and semantic checks
```

> [!NOTE]
> `devkit run` reads `identity.project` straight from `.passport.json` — pass `--label` and `--kind`, and skip redundant `--project` flags.

### 3. Compose in TypeScript

```ts
import { evaluateQuality } from 'stitchdevkit/quality';
import { createHttpProbe } from 'stitchdevkit/release';
import { readNodeQueue, readNodeRunProgress } from 'stitchdevkit/release/run-observation';

const verdict = await evaluateQuality({ root: process.cwd() });
const probe = createHttpProbe({
  id: 'health',
  url: 'http://127.0.0.1:3000/health',
  expectedStatus: 200,
  phase: 'post-activation',
});
const [queue, progress] = await Promise.all([readNodeQueue(), readNodeRunProgress()]);
```

Runnable examples: [`quality-check.ts`](./examples/quality-check.ts) · [`release-project.ts`](./examples/release-project.ts) · [`bun-systemd-nextjs-release.ts`](./examples/bun-systemd-nextjs-release.ts) · [`bun-dev-stand.ts`](./examples/bun-dev-stand.ts) · [`run-admission.ts`](./examples/run-admission.ts) · [`site-verification.ts`](./examples/site-verification.ts)

---

## Package surface

Compiled `.js` + strict `.d.ts` (`Bundler` & `NodeNext`, `skipLibCheck: false`). Applications pick their own StitchKit version independently.

| Entrypoint | Runtime | Role |
|---|---|---|
| `stitchdevkit` | Node / Bun | Core accountability, finite command runner, suite manifests & receipts |
| `stitchdevkit/quality` | Node / Bun | Quality verdict, Biome 2.6 presets, GritQL plugins, passport, backlog & policy |
| `stitchdevkit/release` | Node / Bun | Exact-SHA release engine, probes, migration safety, supervisors & run admission |
| `stitchdevkit/app` | Node / Bun | Short application declaration (`defineApp` and role presets) |
| `stitchdevkit/cli` | Node / Bun | Unified `devkit` CLI Zod output schemas (`DevkitCliOutputSchemas`), agent detection & error contracts |
| `stitchdevkit/runtime` | Node / Bun | Zero-weight application runtime heartbeat & release identity binding |
| `stitchdevkit/fs` | Pure `node:*` | Exact-mode filesystem helpers (zero external dependencies) |
| `stitchdevkit/primitives` | **Browser-safe** | Wire primitives, semantic versions, passport identity & epoch parser |
| `stitchdevkit/release-transition` | **Browser-safe** | Zod-only release transitions, incident cards & transition journal |
| `stitchdevkit/release/artifacts/browser` | **Browser-safe** | Release content contracts & changelog parser (zero `node:` / `oxc-parser`) |
| `stitchdevkit/release/contracts` | **Browser-safe** | Release, node-observation, publication, receipt & source-evidence contracts + pure sync verifiers |
| `stitchdevkit/product` | **Browser-safe** | StitchDevKit described for an installer of products: repository, command & release keys |
| `stitchdevkit/evidence` | **Browser-safe** | Task evidence v3 schemas, folder/layout/proves helpers & byte-signature verification |
| `stitchdevkit/document-media` | **Browser-safe** | Markdown inline media path containment, unified SVG refusal, mention parser & comparison titles |
| `stitchdevkit/project` | Node / Bun | From a directory to its project, checkouts & declared face; the picture's bytes by digest |
| `stitchdevkit/project/browser` | **Browser-safe** | Schemas of that answer: project, checkouts, face & picture |
| `stitchdevkit/quality/backlog/browser` | **Browser-safe** | Backlog, participant, relation, research, passport & waiting-on contracts |
| `stitchdevkit/quality/document-blocks` | **Browser-safe** | Document data block schemas (`callout`, `metrics`, `flow`, `timeline`, `graph`, `offers`, `benchmark`, `bench`, `mockup`, records), strict validator & JSON Schema exporter |
| `stitchdevkit/quality/requirements` | **Browser-safe** | Release requirements, conformance corpus & task-result proof contracts |
| `stitchdevkit/release/run-observation` | Node / Bun | Live node queue, named runs, progress, publications in flight, memory pauses & workload runner |
| `stitchdevkit/release/read-only` | Node / Bun | Lightweight read-only node observation contracts, client & local delivery |
| `stitchdevkit/release/node-control` | Node / Bun | Revision publication, route fragments/logging, node jobs & runtime plans |
| `stitchdevkit/release/artifacts` | Node / Bun | Changelog, release content, task-result builds, consumer updates & maintenance |

<details>
<summary>All 49 subpaths and 1 CLI binary</summary>

**Remaining subpaths:** `stitchdevkit/canonical-json-web`, `stitchdevkit/program-stitchkit`, `stitchdevkit/darwin-native-packaging`, `stitchdevkit/vendored-archives`, `stitchdevkit/batch-land`, `stitchdevkit/release/adapters`, `stitchdevkit/release/epochs`, `stitchdevkit/release/read-only/wire-client`, `stitchdevkit/release/probes/mcp`, `stitchdevkit/release/ci-run`, `stitchdevkit/release/library`, `stitchdevkit/release/npm`, `stitchdevkit/release/installable`, `stitchdevkit/release/publication`, `stitchdevkit/release/desktop-dev`, `stitchdevkit/release/dev-stand`, `stitchdevkit/quality/biome`, `stitchdevkit/quality/biome-core`, `stitchdevkit/quality/biome-tailwind`, `stitchdevkit/quality/plugins/*`, `stitchdevkit/quality/passport`, `stitchdevkit/quality/backlog`, `stitchdevkit/quality/policy`.

**CLI binary:** `devkit` (subcommands: `setup`, `deploy`, `releases`, `rollback`, `env`, `bind`, `explain`, `check`, `launch-diff`, `release`, `dev`, `process`, `run`, `doctor`, `doc`, `verify`, `quality`, `installable`, `projects`, `vendored`, `artifact-gate`, `land`, `deps`, `prisma`, `sqlite`, `status`, `update`, `settings`, `queue`, `release-history`, `apps`, `apps-install`, `source`, `hold`, `resume`, `stand-pauses`).

</details>

## Platform support

| Capability | Linux x64 | macOS arm64 | Notes |
|---|---|---|---|
| Quality (`biome`, GritQL, passport, backlog) | Supported | Supported | Bun & Node 24+ |
| Release engine, probes, static sites, systemd | Supported | Supported (systemd Linux-only) | Exact-SHA immutable releases |
| Shared node run admission & cgroup v2 | Supported | Limited | cgroup v2 scopes require Linux systemd |
| macOS desktop signing & notarization | — | Supported | Requires `codesign` & `notarytool` |

---

## Developing & publishing

Requires [Bun](https://bun.sh) `1.4.5` and Git (no root privileges or fleet config needed):

```bash
bun install --frozen-lockfile
bun run check                                         # cold tsc across packages, scripts, tests & examples
bun run lint                                          # Biome format, imports & project rules
bun test --isolate packages/sdk/test/doctor.test.ts   # single test file in isolation
bun run gates                                         # full snapshot gate with coverage floors
```

<details>
<summary>Release suite, consumer updates &amp; publication safeguards</summary>

Source manifests keep `"private": true` so accidental `npm publish` from source fails with `EPRIVATE`; publishable artifacts are assembled strictly inside `dist/`.

```bash
bun run release <version> --message <file>                  # publish DevKit: prove, tag, sign, GitHub Release, npm
bun run pack:release dist/release v<version>                 # pack clean tree into archive + manifests
devkit consumer-update /path/to/consumer --issuer <origin>   # update an adopted consumer checkout
bun run publication:snapshot --out /tmp/devkit-snapshot      # deterministic history-free source snapshot
bun run publication:snapshot --verify /tmp/devkit-snapshot   # verify SOURCE_MANIFEST.json digests & modes
bun run publication:notices:check                            # verify THIRD_PARTY_NOTICES.txt
bun run publication:stage-npm                                # assemble publishable dist/npm-package
bun run publication:assemble                                 # build dist/public-release/{release,rollback}
bun run publication:guard                                    # verify npm metadata & source private guard
bun run gen:llms:check                                       # verify llms.txt is current
```

Signed release: [`docs/architecture/publication.md`](docs/architecture/publication.md)

</details>

---

## Documentation

| Path | Start here |
|---|---|
| **Adopting in a repo** | [`.passport.json`](docs/architecture/passport.md) · [Quality](docs/architecture/quality-adoption.md) · [Run Queue](docs/architecture/shared-run-admission.md) · [Releases](docs/architecture/release-adoption.md) · [Breaking Changes](packages/sdk/CONSUMER_BREAKING_CHANGES.md) · [`llms.txt`](./llms.txt) |
| **Operating & hacking** | [Vision](./docs/VISION.md) · [Boundaries](docs/architecture/package-boundaries.md) · [Release Engine](docs/architecture/release-engine.md) · [Control Plane](docs/architecture/node-control-plane.md) · [`CONTRIBUTING.md`](./CONTRIBUTING.md) · [`CLAUDE.md`](./CLAUDE.md) |

<details>
<summary>Full architecture &amp; decision reference (65 architecture docs + ADR)</summary>

#### Quality, passports & repository contracts
- [`passport.md`](docs/architecture/passport.md) — Current shape of `.passport.json`, naming history and schema/reader boundary
- [`quality-adoption.md`](docs/architecture/quality-adoption.md) — Biome, GritQL plugins, semantic policy and quality evidence
- [`backlog-contract.md`](docs/architecture/backlog-contract.md) — Task-link grammar, checker with repair mode and conformance corpus
- [`task-cards.md`](docs/architecture/task-cards.md) — A task as a card, who does it and what still holds it, read by one function
- [`document-data-blocks.md`](docs/architecture/document-data-blocks.md) — Browser-safe schemas, strict parser, Markdown checker, JSON Schema export and CLI gate for built-in and hyphenated records blocks
- [`task-evidence.md`](docs/architecture/task-evidence.md) — `devkit evidence` that builds and checks the evidence of a task and puts before and after side by side, browser-safe Task Evidence v3 schemas, layout/path/proves helpers, byte-signature checks and strict evidence folder gate
- [`document-media.md`](docs/architecture/document-media.md) — Browser-safe Markdown inline media contract (`<docs>/assets/<doc>/`, unified SVG refusal, comparison titles) and `devkit doc check` / `devkit doc attach`
- [`work-file.md`](docs/architecture/work-file.md) — A work that describes the fields of its own records, how a program reads it and what `devkit doc check` says of a mistake
- [`document-id.md`](docs/architecture/document-id.md) — The number a document or a task keeps for good, who gives it and what the check refuses, and `devkit doc id`
- [`document-status.md`](docs/architecture/document-status.md) — The closed words for the type and status of research, decisions and architecture, their names for a person, the rows of `reviews`, and `devkit doc status`
- [`repository-content-evidence.md`](docs/architecture/repository-content-evidence.md) — Versioned quality declarations and bounded read-only checkout receipts
- [`epochs.md`](docs/architecture/epochs.md) — Observation epochs as Markdown journals in the repository
- [`consumer-accountability.md`](docs/architecture/consumer-accountability.md) — Receipt, gate attestation and self-verification

#### Shared runs, observation & node operations
- [`devkit-cli.md`](docs/architecture/devkit-cli.md) — Unified `devkit` CLI binary, `releases`, argumentless `rollback`, zero-echo `env`, one-command `setup`, failed-role log tails, agent detection and published Zod schemas (`stitchdevkit/cli`)
- [`shared-run-admission.md`](docs/architecture/shared-run-admission.md) — One node slot, workload lifetime and enforcement envelope for all launchers
- [`node-settings.md`](docs/architecture/node-settings.md) — Every setting of a machine in one `settings.json`, `devkit settings`, and what older versions on the same node read
- [`work-backup.md`](docs/architecture/work-backup.md) — An encrypted copy of the work no remote has (`devkit backup`): what is in it, how it is watched and written out again
- [`project-runs.md`](docs/architecture/project-runs.md) — Node-owned lifecycle for project runs, system services, native apps, open targets and simulators
- [`host-apps-operator.md`](docs/architecture/host-apps-operator.md) — Interactive `apps` operator surface, commands and exact restarts
- [`quick-run.md`](docs/architecture/quick-run.md) — Single-command declaration-free systemd process launcher, export to `devkit.dev.ts` and 1-to-1 PM2 command replacement reference
- [`dev-stands.md`](docs/architecture/dev-stands.md) — Local `devkit dev` stack orchestration (`devkit.config.ts` / `devkit.dev.ts`, conditional dependencies, oneshot jobs, readiness) node parking across hot, idle, cold and pinned states, and one journaled method to start, stop, restart and remove stands and quick runs from every surface
- [`delivery-stages.md`](docs/architecture/delivery-stages.md) — One delivery from the finished change to the installed product, split into stages that add up to it and compared with the earlier ones (`devkit delivery`)
- [`desktop-dev-supervisor.md`](docs/architecture/desktop-dev-supervisor.md) — Desktop development stack supervision, Vite silence/page-walk self-healing, macOS app-bundle staging and restart gates
- [`batch-land.md`](docs/architecture/batch-land.md) — Dependency-ordered, locked, checked atomic batch landing with safe rollback and observer retouch recovery
- [`node-control-plane.md`](docs/architecture/node-control-plane.md) — Node-local releases, immutable serving, environment placement, routing inventory and federated actions
- [`node-contract.md`](docs/architecture/node-contract.md) — Unified multi-section node snapshot, segmented event stream, stateless journald target logs, evolution rules and read socket permissions
- [`node-owned-logging.md`](docs/architecture/node-owned-logging.md) — Route declarations, effective-context verification, writer receipts and scanner migration
- [`node-update.md`](docs/architecture/node-update.md) — `devkit update`, automatic Linux/macOS schedules, progress, JSON and preview
- [`dev-delivery.md`](docs/architecture/dev-delivery.md) — Fast reversible working-tree dev delivery (`dev:deliver`, `dev:restore`, `dev:status`) across fleet nodes carrying a valid shared zone mark
- [`release-history.md`](docs/architecture/release-history.md) — Every release a machine made, kept without a term, and how other keepers hand theirs over
- [`release-observation.md`](docs/architecture/release-observation.md) — Stable identity, durable journal, lifecycle events, verdicts and external availability evidence
- [`availability-and-switching-policy.md`](docs/architecture/availability-and-switching-policy.md) — Availability measurement standard (`httpAvailabilityMeasurement`) and `zero-downtime` vs `disruptive` switching policy
- [`traffic-switch.md`](docs/architecture/traffic-switch.md) — Node traffic switch: health-checked switch with drain, pause for single-instance roles, updates by handing its sockets to its successor, restart without lost requests
- [`traffic-switch-migration-playbook.md`](docs/architecture/traffic-switch-migration-playbook.md) — Step-by-step migration playbook for project-owned nginx vhosts, sibling stage rehearsal, role-to-role calls, gate attestation and availability verification
- [`application-lifecycle-evidence.md`](docs/architecture/application-lifecycle-evidence.md) — Correlated stop-to-ready attestations independent of supervisor timing

#### Release engine & delivery targets
- [`release-engine.md`](docs/architecture/release-engine.md) — State machine and core/integration boundary
- [`release-adoption.md`](docs/architecture/release-adoption.md) — Full integration of release tooling into a consumer repository
- [`release-explain-and-migrations.md`](docs/architecture/release-explain-and-migrations.md) — Versioned release-explain/v1 schema, plan diffing, semantic plan assertions and automatic consumer-update migrations
- [`release-origin.md`](docs/architecture/release-origin.md) — Signed content-addressed origin, its writer, readers and replicas
- [`release-acceleration.md`](docs/architecture/release-acceleration.md) — Parallel dependency waves, persistent caches and selective activation without dropping gates
- [`release-cards.md`](docs/architecture/release-cards.md) — Terminal release transitions as typed data, thin formatters and atomic incident journal
- [`product-release.md`](docs/architecture/product-release.md) — Release unit versioning, immutable delivery and observable placement
- [`selective-publication.md`](docs/architecture/selective-publication.md) — Publication intent, serving baselines and immutable composition
- [`managed-application-runtime.md`](docs/architecture/managed-application-runtime.md) — Canonical release passport, component gates and bounded application-state projection
- [`managed-deployment.md`](docs/architecture/managed-deployment.md) — One declaration, verified producer artifacts and exact supervisor bindings
- [`production-runtime-manifest.md`](docs/architecture/production-runtime-manifest.md) — Typed desired runtime state sealed into exact releases
- [`runtime-generation.md`](docs/architecture/runtime-generation.md) — Per-generation environment/boot declarations, systemd verification and rollback
- [`launch-diff.md`](docs/architecture/launch-diff.md) — Read-only pre-release comparison of declared process launch fields against live systemd units or legacy snapshots
- [`systemd-migration.md`](docs/architecture/systemd-migration.md) — One-time migration from legacy PM2 setups to native systemd and `devkit dev`
- [`migration-safety.md`](docs/architecture/migration-safety.md) — Destructive migration verdicts
- [`prisma-generation.md`](docs/architecture/prisma-generation.md) — Watch-safe `devkit prisma generate`, gitignored input/output fingerprinting, `devStandFromApp` job wiring and `devkit doctor` hygiene checks
- [`small-apps.md`](docs/architecture/small-apps.md) — A page, a small server or one SQLite file: from a folder to a release
- [`static-site-release.md`](docs/architecture/static-site-release.md) — Releasing prebuilt static sites with directory routes and node probes
- [`site-verification.md`](docs/architecture/site-verification.md) — Checking dynamic HTTP sitemaps and server-rendered pages, resuming a crawl and comparing builds
- [`installable-release.md`](docs/architecture/installable-release.md) — Sealing a release applications install (`stitch-release/1`) and proving its `install.sh` in clean home folders
- [`desktop-release.md`](docs/architecture/desktop-release.md) — Signing nested macOS binaries, notarization, Gatekeeper verification and update packages
- [`artifact-channel.md`](docs/architecture/artifact-channel.md) — CLI and local MCP artifact distribution channels: publication lag gate, isolated publication and delivery probe
- [`task-result-publication.md`](docs/architecture/task-result-publication.md) — Immutable implementation identity, build evidence and publication journal resolver

#### Packaging, adoption & publication
- [`package-boundaries.md`](docs/architecture/package-boundaries.md) — Separate APIs of one package and installation boundaries
- [`release-suite.md`](docs/architecture/release-suite.md) — Packer, manifests, integrity and the stages that publish DevKit
- [`release-library.md`](docs/architecture/release-library.md) — Library publication primitive: tags, packages, proofs, signer and the shared stages
- [`consumer-adoption.md`](docs/architecture/consumer-adoption.md) — Suite updater and transactional rollback
- [`devkit-deps.md`](docs/architecture/devkit-deps.md) — Dependency upgrade CLI (`devkit deps`): registry resolution, credentials, limits, signed Ed25519 tarballs and atomic multi-root rollback
- [`publication.md`](docs/architecture/publication.md) — History-free source snapshots, license notices, dist-only npm packaging and signed installs
- [`publication-readiness.md`](docs/architecture/publication-readiness.md) — Separating reusable source bytes from private evidence and history review
- [`CONSUMER_BREAKING_CHANGES.md`](packages/sdk/CONSUMER_BREAKING_CHANGES.md) — Version-to-version consumer migration guide
- [`2026-08-14-consumer-agnostic-devkit.md`](docs/decisions/2026-08-14-consumer-agnostic-devkit.md) — Architectural decision on the ownership boundary between DevKit and consumers

</details>

---

<p align="center">
  <a href="./CONTRIBUTING.md">Contributing</a> ·
  <a href="./SECURITY.md">Security</a> ·
  <a href="./AGENTS.md">AGENTS.md</a> ·
  <a href="./CLAUDE.md">CLAUDE.md</a> ·
  <a href="./LICENSE">MIT License</a> ·
  <a href="./THIRD_PARTY_NOTICES.txt">Third-Party Notices</a>
</p>
