---
title: Artifact distribution channel
description: Release primitive for CLI and local MCP artifact channels — publication lag gate, isolated post-activation publication and public-phase HTTP delivery probe from one declaration.
type: architecture
status: active
created: 2026-12-03 15:05 +08:00
updated: 2026-12-03 15:05 +08:00
---

# Artifact distribution channel

Applications that distribute standalone CLI or local MCP binaries from their own HTTP origin need three release controls around that channel:

1. **Publication lag gate** during `validate`: refuse a candidate release whose artifact version regresses behind what is already published, whose shipping sources drifted without a version bump, or whose currently deployed release sits unpublished when the candidate cannot self-heal it.
2. **Isolated post-activation publication**: when an activation lands a newer artifact version on a self-publishing channel, build and publish from a clean clone of the exact release commit with owner-only secret files and a declared environment.
3. **Public-phase delivery probe**: fetch the live manifest and verify every advertised archive URL returns HTTP `200`, is not JSON, carries valid gzip magic bytes, and satisfies signature requirements.

One `ReleaseArtifactChannel` declaration drives all three stages. A product that distributes several artifacts (for example a CLI binary and a local MCP server binary) declares an array of channels.

## Ownership boundary

DevKit owns release gating, isolated publication orchestration and delivery verification. DevKit does not define its own build manifest schema, signature verifier, or version comparator:

- `CliBuildManifestSchema`, `CliBuildManifest`, `CliTrustRoot`, `compareCliVersions`, `verifyCliManifest`, and `cliSignatureAccepted` are imported directly from `stitchkit/cli`.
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
    unpublishedState: {
      status: 503,
      bodyIncludes: 'CLI_UNPUBLISHED',
    },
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

`readPublishedArtifact(manifestUrl, options)` fetches the channel manifest under a bounded timeout (15 seconds by default) and validates it with `CliBuildManifestSchema`:

- HTTP `404` returns `null` (channel empty).
- HTTP `503` returns `null` only when `unpublished503BodyIncludes` is declared and appears in the response body. A `503` without that declaration is an outage, not an empty channel, and throws.
- Any other non-2xx status, transport error, timeout, malformed JSON, schema violation, or `expectedName` mismatch throws with the channel label and URL, preserving `{ cause }`.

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

The `devkit-artifact-gate` CLI wraps `runArtifactPublicationGate` for `validate` stage commands:

```bash
devkit-artifact-gate scripts/release/artifact-channels.ts
devkit-artifact-gate scripts/release/artifact-channels.ts --channel cli --cwd .
```

The command loads `releaseArtifactChannels`, `releaseArtifactChannel`, or the `default` export from the specified module, optionally filters by `--channel <id>` (exiting 1 on unknown IDs), prints one verdict line per channel, and exits `0` only when every selected channel passes.

### Shipping source detection

- `changedPathsSince(repositoryRoot, sinceCommit, paths)` runs `git diff --name-only <sinceCommit> -- <paths...>` and `git ls-files --others --exclude-standard -- <paths...>` with `--no-optional-locks` so `.git/index` is never mutated. It deduplicates and sorts results, and throws on non-zero exit (missing commit or shallow checkout).
- `componentShippingPaths(graph, componentId)` walks `dependencies` transitively with a cycle guard, strips trailing `/**` suffixes from `inputs`, and throws on unknown component IDs.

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

`publishDeployedArtifact` combines `artifactChannelAction`, `publishArtifactFromRepository`, and a post-publish `readPublishedArtifact` verification confirming the live channel now reports the deployed version.

## Public-phase delivery probe

`artifactDeliveryProblems` validates a manifest and its measured asset responses without I/O:

- Valid `CliBuildManifestSchema`, matching `expectedName`, and at least one asset.
- Signature present when `requireSignature !== false`; when `trust` is supplied, verified via `verifyCliManifest` and `cliSignatureAccepted`.
- For every asset: expected compression (`'gzip'` by default), HTTP `200`, non-`application/json` content type, and opening gzip magic bytes `1f 8b` when compressed with gzip.

`measureArtifactAsset` reads at most the first 2 bytes from `response.body.getReader()` (handling 1-byte chunks and aborting stalled streams) and cancels the reader in `finally`.

`verifyArtifactDelivery` fetches the manifest, returns `'unpublished'` only when `unpublishedState` is declared and both status and body marker match, otherwise measures every advertised asset URL in parallel and throws a combined failure message listing every problem. Each request has its own timeout (15 seconds by default); a channel that declares `deliveryDeadlineMs` also gets one deadline for the manifest and every asset together.

`createArtifactDeliveryProbe` returns a `ReleaseProbe` in the `'public'` phase:

- Only when `context.activation?.purpose === 'activation' && context.activation.sha === context.sha` and `channel.publication` is configured does it run publication before verification.
- On `rollback`, `recovery`, missing `activation`, or mismatched `activation.sha`, it never publishes — it only verifies live delivery, so rolling back to an older commit never overwrites or fails a newer published channel.
- If a self-publishing channel still reports `'unpublished'` after activation publication, the probe fails explicitly.
- A publication that fails is refused with the commit and the channel's `manualRecovery` command, so the operator who finishes it by hand reads what to run.
- `dependsOn` and `process` are carried onto the probe: name the public probe of the service that serves the channel, so a channel is published only after that service answered.
