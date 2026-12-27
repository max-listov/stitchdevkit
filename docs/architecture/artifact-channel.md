---
title: Artifact distribution channel
description: Release primitive for CLI and local MCP artifact channels — publication lag gate, isolated post-activation publication and public-phase HTTP delivery probe from one declaration.
type: architecture
status: active
created: 2026-12-03 15:05 +08:00
updated: 2026-12-06 18:50 +04:00
---

# Artifact distribution channel

Applications that distribute standalone CLI or local MCP binaries from their own HTTP origin need three release controls around that channel:

1. **Publication lag gate** during `validate`: refuse a candidate release whose artifact version regresses behind what is already published, whose shipping sources drifted without a version bump, or whose currently deployed release sits unpublished when the candidate cannot self-heal it.
2. **Isolated post-activation publication**: when an activation lands a newer artifact version on a self-publishing channel, build and publish from a clean clone of the exact release commit with owner-only secret files and a declared environment.
3. **Public-phase delivery probe**: fetch the live manifest and verify every advertised archive URL returns HTTP `200`, is not JSON, carries valid gzip magic bytes, and satisfies signature requirements.

One `ReleaseArtifactChannel` declaration drives all three stages. A product that distributes several artifacts (for example a CLI binary and a local MCP server binary) declares an array of channels.

## Ownership boundary

DevKit owns release gating, isolated publication orchestration and delivery verification. DevKit does not define its own build manifest schema, signature verifier, or version comparator:

- `CliBuildManifestSchema`, `CliBuildManifest`, `CliTrustRoot`, `CliTrustRootSchema`, `compareCliVersions`, and `verifyCliManifest` are imported directly from `stitchkit/cli`. Signature verification validates `trust` with `CliTrustRootSchema` (requiring at least one valid Ed25519 public key and rejecting empty, padded, or prototype-polluting key ids) and requires strictly `verdict === 'valid'` (never `cliSignatureAccepted`).
- Unpublished-channel detection for the `'stitchkit-cli-distribution'` preset delegates directly to `isCliDistributionUnpublishedResponse` from `stitchkit/cli/publish` (matching `CLI_DISTRIBUTION_UNPUBLISHED_RESPONSE`: HTTP `503` with `x-stitchkit-cli-distribution-state: unpublished`, without copying prose or consuming the response body).
- How an artifact version is computed for a commit (`versionAt`, optional `candidateVersion`) and how the live deployed commit is queried (`readDeployedCommit`) are supplied by the product declaration.

## Channel declaration

Use `defineReleaseArtifactChannel` from `stitchdevkit/release` to validate a channel eagerly at definition time:

```ts
import {
  changedPathsSince,
  componentShippingPaths,
  createArtifactDeliveryProbe,
  defineReleaseArtifactChannel,
} from 'stitchdevkit/release';

export const releaseArtifactChannels = [
  defineReleaseArtifactChannel({
    id: 'cli',
    artifactName: 'example-cli',
    label: 'CLI',
    manifestUrl: 'https://api.example.com/cli/channels/stable/manifest.json',
    readDeployedCommit: async (signal) => {
      const response = await fetch('https://api.example.com/api/health', { signal });
      if (!response.ok) throw new Error(`health answered HTTP ${response.status}`);
      const body = (await response.json()) as { release: string };
      return body.release;
    },
    versionAt: async (sha, repositoryRoot) => readVersionAtCommit(sha, repositoryRoot),
    changedSincePublished: (publishedCommit, repositoryRoot) =>
      changedPathsSince(
        repositoryRoot,
        publishedCommit,
        componentShippingPaths(componentGraph, 'cli'),
      ),
    versionFile: 'packages/cli/package.json',
    probeId: 'cli-delivery',
    publication: {
      baseUrl: 'https://api.example.com',
      distributionDir: '/var/lib/example/cli',
      command: ({ baseUrl, distributionDir }) => [
        'bun',
        'run',
        'cli:publish',
        '--base-url',
        baseUrl,
        '--out-dir',
        distributionDir,
      ],
      secrets: {
        CLI_SIGNING_KEY_FILE: {
          file: '/etc/example/cli-signing.pem',
          as: 'path',
        },
      },
    },
    manualRecovery: 'run `bun run cli:publish` from the deployed release commit',
    unpublishedState: 'stitchkit-cli-distribution',
  }),
];

export const cliDeliveryProbe = createArtifactDeliveryProbe({
  id: 'cli-delivery',
  channel: releaseArtifactChannels[0]!,
  dependsOn: ['public-api'],
});
```

The gate gives `readDeployedCommit` an `AbortSignal` and stops waiting after `deployedCommitTimeoutMs`
(15 seconds by default), refusing with `cannot read the deployed commit`: pass the signal to `fetch`
and refuse an answer that is not 2xx, because the gate only checks that what returns is a commit SHA.

Omitting `publication` marks the channel as manually published (`publishMode: 'manual'`). Declaring `publication` enables automatic post-activation publication (`publishMode: 'on-activation'`).

## Reading the published manifest

`readPublishedArtifact(manifestUrl, options)` fetches the channel manifest under a bounded timeout (15 seconds by default) and byte ceiling (`256 KiB`), validates it with `CliBuildManifestSchema`, and enforces `requireSignature` / `trust` when supplied:

- When `unpublishedState` is omitted, HTTP `404` returns `null` (channel empty) and any other non-2xx status (including `503`) throws.
- When `unpublishedState` is `'stitchkit-cli-distribution'`, `readPublishedArtifact` delegates directly to `isCliDistributionUnpublishedResponse` from `stitchkit/cli/publish`, returning `null` only for HTTP `503` carrying `x-stitchkit-cli-distribution-state: unpublished` (`reason: 'missing'`). Fault `503` responses from `createCliDistributionRoutes` (`untrusted-signature`, `invalid-manifest`, `empty-trust-root`, `unconfigured-root`, `unsafe-path`, `io-error`, which emit `x-stitchkit-cli-distribution-state: unavailable`), generic or proxy `503` responses, and `404` responses all fail closed.
- When `unpublishedState` is an explicit `{ status, bodyIncludes }` matcher, ONLY that exact status with the matching body marker returns `null`; any other status (including `404` on a `503` channel) throws so misconfigured routes cannot pass as empty channels.
- A bootstrapped channel whose `validate` gate declares `unpublishedState` can pass `unpublishedState: null` on `createArtifactDeliveryProbe` when live delivery probes must fail closed on any non-200 manifest response, including an empty channel.
- Any other non-2xx status, transport error, timeout, oversized body, malformed JSON, schema violation, `expectedName` mismatch, or signature/trust failure throws with the channel label and URL, preserving `{ cause }`.

## Publication lag gate

`artifactPublicationVerdict` is a pure, I/O-free decision function evaluated in six deterministic steps:

1. **Same-commit equivalence**: if `published !== null && released !== null && published.commit === released.commit`, `released` is ignored.
2. **Empty channel**: passes with a mode-specific message explaining whether activation will publish automatically or manual publication is required after deploy.
3. **Monotonic version floor**: compares `candidateVersion` against `published.version` using `compareCliVersions`. Incomparable versions or a candidate older than published fail closed (`version only moves forward`).
4. **Unpublished deployed release**: when the live deployed commit is ahead of the published manifest:
   - If `publishMode === 'on-activation'` and `candidateVersion >= released.version`, passes because activating the candidate will publish and heal the lag.
   - Otherwise (`publishMode === 'manual'` or candidate older than deployed), fails with both versions, both commits, optional `probeId`, why self-healing cannot occur, and `manualRecovery`.
5. **Same version source drift**: when `candidateVersion` equals `published.version` and `changedSincePublished` is non-empty, fails listing up to 10 changed paths and `versionFile` when provided.
6. **Newer version**: passes with a mode-specific message.

`runArtifactPublicationGate` executes this check for every channel in a declaration, reading `HEAD`, fetching the published manifest and deployed commit in parallel, and failing closed on any I/O, manifest, SHA, or Git error.

The `devkit artifact-gate` CLI wraps `runArtifactPublicationGate` for `validate` stage commands:

```bash
devkit artifact-gate scripts/release/artifact-channels.ts
devkit artifact-gate scripts/release/artifact-channels.ts --channel cli --cwd .
```

The command loads `releaseArtifactChannels`, `releaseArtifactChannel`, or the `default` export from the specified module, optionally filters by `--channel <id>` (exiting 1 on unknown IDs), prints one verdict line per channel, and exits `0` only when every selected channel passes.

### Retired deployment root relocation handoff

When a self-hosted application relocates its `runtimeRoot` via `deployment-retire` → copy `state/` → `apps deployment-root-relocate --to <newRoot>` → `deploy`, its HTTP backend is intentionally stopped until the new root activates. During that single pre-activation deploy, DevKit queries `apps deployment-retirement-state` on the target node and, only when the deployment is proven `retired` at the target `runtimeRoot` with a known `retiredReleaseSha`, passes a `0o600` `retired-deployment-handoff/v1` file path via `DEVKIT_RETIRED_DEPLOYMENT_HANDOFF` (`RETIRED_DEPLOYMENT_HANDOFF_ENV`):

- `devkit artifact-gate` (`runArtifactPublicationGate`) keeps the live HTTP path whenever `DEVKIT_RETIRED_DEPLOYMENT_HANDOFF` is unset, so live HTTP `502`/`503` outages on an active deployment always fail closed.
- Engine-materialized handoffs also emit `DEVKIT_RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT` (`RETIRED_DEPLOYMENT_HANDOFF_REPOSITORY_ROOT_ENV`) naming the canonical gated repository root. `readRetiredDeploymentHandoff`, `resolveDeploymentPredecessorCommit`, and `runArtifactPublicationGate` ignore an ambient handoff whose scoped repository root differs from the checked `repositoryRoot`, so unit tests running inside a gate wave on synthetic temporary Git checkouts stay isolated without passing `env: {}`. Individual component gates that must never inherit a handoff (even on the checkout root) can also declare `retiredHandoff: 'omit'`.
- When `DEVKIT_RETIRED_DEPLOYMENT_HANDOFF` is set for the matching repository root, self-hosted channels (`publication.distributionDir` strictly inside `handoff.runtimeRoot`) read the relocated `manifest.json` through `apps deployment-retired-manifest` (which re-verifies `status: "retired"` on the node and refuses uncopied manifests still sitting in `retiredRuntimeRoot`), validate the JSON and Ed25519 signature against `channel.trust`, and evaluate the exact same `artifactPublicationVerdict` against `retiredReleaseSha` so version downgrades and unbumped source changes remain refused.
- Consumer predecessor source gates can adopt `resolveDeploymentPredecessorCommit` (alongside `readRetiredDeploymentHandoff`, `verifyRetiredDeploymentHandoff`, `probeRetiredDeploymentHandoff`, `withMaterializedRetiredHandoff`, and `RetiredDeploymentHandoffSchema` from `stitchdevkit/release`) to resolve the live commit over HTTP when active and fall back to the node-verified `retiredReleaseSha` only when an authoritative handoff is issued. For local `devkit verify --gate .` checks on fix commits authored while a deployment is retired, pass `retiredDeploymentHandoff: 'bound' | 'local'` (or an explicit `{ mode: 'bound' | 'ssh' | 'local', ... }` `ProjectRetiredHandoffTarget`) to `executeReleaseGates` / `executeEveryReleaseGate`, where `'bound'` resolves the target SSH alias from `devkit bind` via `readDeploymentBinding` (failing closed with `ReleaseNodeBindingRefusal` when unbound), or invoke the runner's `gate` command (`gate [--local]`). Note: omit `expectedSshHost` when the same gate can run under `--local` on the target node (`nodeTarget.mode === 'local'`), because `expectedSshHost` strictly requires an SSH handoff target.

### Shipping source detection

- `changedPathsSince(repositoryRoot, sinceCommit, paths)` verifies `repositoryRoot` is the Git working tree root (refusing subdirectories and bare repositories), runs `git diff --no-ext-diff --name-only <sinceCommit>^{commit} -- <paths...>` and `git ls-files --others --exclude-standard -- <paths...>` with `--no-optional-locks` in a declared environment scrubbed of `GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE` so parent git hooks cannot redirect checks and `.git/index` is never mutated. It validates every path against magic pathspecs (`:`), unsupported brace/negation globs (`{`, `}`, `!`), leading `-`, trailing `/`, control characters, absolute paths, and `.`/`..` segments, deduplicates and sorts results, and throws on non-zero exit (missing commit, non-commit SHA, or shallow checkout). A changed test (`*.test.*`, `*.spec.*`, `*_test.*`, `*_spec.*`) asks for no new version: it is left out of the answer, unless a file under `paths` that is not a test names it in quotes (an import, a file read by name, an entry of a manifest).
- `componentShippingPaths(graph, componentId)` walks `dependencies` transitively with a cycle guard, strips trailing `/**` and `/` suffixes from `inputs`, refuses empty or unsupported patterns, and throws on unknown component IDs. Note that it derives paths from declared component `inputs` only (which may contain inline `*` globs and exclude root lockfiles unless declared as component inputs).

## Post-activation publication

`artifactChannelAction` decides what post-activation publication must do:

- Empty channel → `publish`.
- `published.commit === sha` → `current`.
- Incomparable version or `deployedVersion < published.version` → `refuse` (`version only moves forward`).
- `deployedVersion === published.version` → `current`.
- `deployedVersion > published.version` → `publish`.

`publishArtifactFromRepository` executes the publication command safely:

1. **Pre-flight before scratch or subprocesses**: verifies `project.commands.sourceInstall`, `HOME`, `PATH`, and every declared entry in `publication.secrets`.
2. **Owner-only secret enforcement**: `assertOwnerOnlyFile` calls `lstat` (refusing symlinks and non-regular files) and requires `(mode & 0o077) === 0`. `readOwnerOnlySecret` additionally trims and refuses empty files.
3. **Managed scratch isolation**: runs inside `withRunScratch({ prefix: 'stitchdevkit-artifact-publication' })`, cloning `repositoryRoot` with `--no-checkout` and checking out `sha` detached. Scratch is removed in `finally` even when a step fails.
4. **Archive handoff**: copies `<releaseRoot>/.devkit/archives` into the clone when present so offline/vendored installs work without dirtying tracked Git state.
5. **Secret boundary**: `git clone`, `git checkout`, and `sourceInstall` receive only `{ PATH, HOME }` — never secrets. The publish command receives `{ PATH, HOME, ...publication.env, ...secrets }`. Any loaded secret value is rejected if it appears in `argv` and redacted from reported stdout tails and thrown errors.

`publishDeployedArtifact` combines `artifactChannelAction`, `publishArtifactFromRepository`, and a post-publish `readPublishedArtifact` verification confirming the live channel now reports both the deployed version and the exact deployed commit SHA.

## Public-phase delivery probe

`artifactDeliveryProblems` validates a manifest and its measured asset responses without I/O:

- Valid `CliBuildManifestSchema`, matching `expectedName`, and at least one asset.
- Signature present when `requireSignature !== false`; when `trust` is supplied, it must satisfy `CliTrustRootSchema` (non-empty valid Ed25519 keys, no prototype-polluting key ids) at both declaration and verification time and `verifyCliManifest` must return strictly `'valid'`.
- For every asset: expected compression (`'gzip'` by default), HTTP `200`, non-`application/json` content type, and opening gzip magic bytes `1f 8b` when compressed with gzip.

`measureArtifactAsset` reads at most the first 2 bytes from `response.body.getReader()` (handling 1-byte chunks and aborting stalled streams) and cancels the reader in `finally`.

`verifyArtifactDelivery` fetches the manifest within the `256 KiB` cap, returns `'unpublished'` only when `unpublishedState` is `'stitchkit-cli-distribution'` and `isCliDistributionUnpublishedResponse` matches (body-free) or an explicit `{ status, bodyIncludes }` matcher matches, validates the manifest schema, `expectedName`, non-empty `assets`, `requireSignature`/`trust`, compression, and `http:`/`https:` asset URL schemes **before** issuing any asset requests, and only then measures every advertised asset URL in parallel. Each request has its own timeout (15 seconds by default); a channel that declares `deliveryDeadlineMs` also gets one deadline for the manifest and every asset together.

`createArtifactDeliveryProbe` returns a `ReleaseProbe` in the `'public'` phase:

- Only when `context.activation?.purpose === 'activation' && context.activation.sha === context.sha` and `channel.publication` is configured does it run publication before verification.
- On `rollback`, `recovery`, missing `activation`, or mismatched `activation.sha`, it never publishes — it only verifies live delivery, so rolling back to an older commit never overwrites or fails a newer published channel.
- If a self-publishing channel still reports `'unpublished'` after activation publication, the probe fails explicitly.
- A publication that fails is refused with the commit and the channel's `manualRecovery` command, so the operator who finishes it by hand reads what to run.
- `dependsOn` and `process` are carried onto the probe: name the public probe of the service that serves the channel, so a channel is published only after that service answered.
