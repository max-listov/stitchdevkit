# stitchdevkit

One StitchDevKit package: distribution, release operations, Quality, consumer
receipts, self-verification and shared gate attestation.

DevKit declares qualified StitchKit, Zod and Ky as ordinary dependencies. The package
manager installs their graph; DevKit does not copy or reconstruct node_modules. Release and Quality
are public entrypoints of this package: `stitchdevkit/release` and
`stitchdevkit/quality`. The application helper is `stitchdevkit/runtime`.

The suite installer requires a direct `stitchdevkit` `file:` declaration and receipt ownership in
each independent installation boundary, including a workspace root. `doctor` checks the
installed package, its own bytes against the verified suite archive, plus exact dependency versions
and actual module resolution. Missing, overridden or shadow dependencies refuse admission.

The application's StitchKit version is independent of the tool's version. No application
StitchKit dependency is required; a different application version can coexist with the tool's version. Global package-manager
overrides still affect dependencies and are refused when they replace a qualified tool pin. The application runtime helper is a self-contained native-free
bundle with a structural snapshot protocol. Native programs use the packaging factory of
the installation imported by their entrypoint. Operational release runners explicitly use
DevKit's installation, even when application dependencies are available beside their entry.
The public `buildReleaseArtifact` and pre-deploy check select that ownership automatically.
Application programs use their entrypoint's installation. A bundle importing two physical
native loaders is refused ([Bundling a program that imports DevKit](#bundling-a-program-that-imports-devkit)). SDK dependencies are installed normally. Self-contained operational programs package
their own runtime inputs and native companions. Optional host tools remain the consumer's responsibility.

The updater declared by package bin metadata is standalone Bun JavaScript. It runs
from an extracted archive before consumer dependencies are installed. Its complete
JavaScript/native output graph and third-party license notices live under `lib/` and
are covered by the owning launcher's runtime digest.

Machine-owned `.devkit` evidence is excluded from consumer formatting. `verifySelf`
runs the consumer-owned `.devkit/gate.json` declaration at most once, binds the installed
DevKit package to one attestation and reuses it locally while source, commands and
runtime identity remain unchanged. This is developer feedback, not release evidence:
the release engine always executes planned gates on the prepared immutable candidate.

DevKit maintainers run gates and package the library from the repository root.

Public CLI and API entrypoints:

- `devkit verify [consumer-root] [--gate | --trust-key <file> | --signed-release [--release-key <file>]]` verifies the installed consumer release, receipt/lockfiles, Ed25519-signed GitHub Release integrity (`--signed-release`), and gate attestation (`--gate`).
- Suite and origin verification/management: `verifyDevKitSuite`, `stageReleaseOrigin`, `promoteReleaseOrigin`, `readReleaseOrigin`, `materializeReleaseOriginSuite` and `materializeReleaseOriginSource` from `stitchdevkit` (in a DevKit checkout also `bun run suite:verify <manifest>`; the standalone `suite` and `origin` runners are internal `package.json` `entrypoints`, not linked into `node_modules/.bin`).
- `devkit consumer-update <root> [--issuer <node>] [--align] [--dry-run] [--json]` — the installed native launcher chooses the verified target and receives an operation-bound admission from the origin owner; the issuer is the machine's own Wire node until another one is named.
- `devkit restore <root>` puts the archive the consumer's receipt names back into `.devkit/archives/` from the machine's origin, after checking the record's signature and the bytes against the digest it signs.
- `devkit hosted-archive <root> [--repo <owner/name>]` puts that archive into the release
  `stitchdevkit-archive` of the consumer's own private GitHub repository, for the hosted machines
  of that repository (see «Hosted checks» below).
- `devkit update [--dry-run]` — packed target/preview entrypoint; an ordinary apply runs through the native launcher.
  adopts a promoted suite from the machine's signed origin; a machine without one is refused with `origin-unavailable`.
- `devkit doctor <consumer-root> [--suite <manifest>] [--json]` reports adoption
  and next-update readiness.
- `devkit run --label <name> --kind <kind> [--task <reference>] [--attempts <n>] [--wait <seconds>] -- <command>` runs one heavy command (a full
  gate, a whole suite) as one admitted run of the node: it takes the node's run place, runs the
  command in the node's scope with its own output and exit code, and gives the place back. A taken
  place is a refusal that names the holder (exit 75), or a visible queue with `--wait`.
- `devkit land <prepare|apply>` and `stitchdevkit/batch-land` land a prepared multi-file batch into a shared active checkout under an exclusive per-checkout `flock`, ordering JS/TS exporters before importers, running pre-write format checks and post-land checks with third-party-safe rollback, advancing file `mtime` monotonically, and verifying live observers with retouch recovery.
- `devkit deps upgrade [--dry-run] [--json] [--cwd <dir>] [--github-api-base <url>]` upgrades `dependencies`, `devDependencies` and `optionalDependencies` (including `npm:` aliases and signed `file:` tarball dependencies declared in `.passport.json` `rules.dependencies.tarballs`) in every install root of the project — the root with its workspaces and each separately installed root its DevKit declarations name, such as `scripts/release` — to the newest stable, non-deprecated version above the version each dependency is at in `bun.lock` that `bun install` will take (a prerelease moves only to a later prerelease of the same version or to a stable release; nothing above `dist-tags.latest` while the current version is not above it, whether `latest` is deprecated or a prerelease; nothing younger than `install.minimumReleaseAge`, with `install.minimumReleaseAgeExcludes`, from `bunfig.toml`, and under that age the version Bun's stability check takes: a release followed by the next sooner than the age, at most seven days, is passed over as `bun update` passes it over, and a check that comes back to the current version holds the dependency with that reason). For `file:` tarball dependencies declared under `.passport.json` `rules.dependencies.tarballs` (`{ repository, asset, tagPrefix?, publicKeyPem | publicKeyFile }`), it resolves the highest stable (non-draft, non-prerelease) GitHub Release, verifies `SHA256SUMS` against `SHA256SUMS.sig` with the declared Ed25519 SPKI public key, checks the downloaded `.tgz` SHA-256 against the signed sums before any write, refuses downgrades (`deps-tarball-downgrade`), signature/checksum failures and path traversal fail-closed, writes the new archive atomically, updates every referencing manifest across all install roots, runs `bun install`, and removes superseded archives only after all installs succeed. It never writes a version below the current one: a dependency with nothing newer that qualifies is held with its reason, as is one the registry has no package for (HTTP 404), while any other registry refusal ends the run, and the plan refuses with `deps-plan-downgrade` before any write. Each range keeps its form (`^1.2.3`, `~1.2`, `1.x`, `1`, exact; `stitchdevkit` stays exact). Registries, credentials and the quarantine of fresh versions come from the same `.npmrc`, `bunfig.toml` and environment `bun install` reads, read as Bun reads them: through a symbolic link, an empty file as empty, and a file that exists and cannot be read passed over and named in the plan (`configNotRead`); a value it cannot use, such as an unset `${VARIABLE}`, is refused with `deps-registry-config-invalid` instead of falling back to the public registry. What it does not rewrite it names in the plan (`skipped`, with the reason): `peerDependencies` (and the plan moving the package's own copy past that range), `overrides` and `resolutions` (a dependency they name is held, since the install takes their version), catalogs and `catalog:` dependencies, `workspace:*` and undeclared `file:` or other non-registry specs. It honors `.passport.json` `rules.dependencies.pin`, runs `bun install` (and `bun update` for ranges that already admit the newer version), and fails on any unpinned stable update `bun outdated` (`-r` in workspaces) still reports (a version it marks `*` under the age is the newest one Bun takes: not above the current version, it is no update), naming why a compound range was left as written. It applies everything or nothing: when an install fails after writes begin, every manifest, lockfile and tarball archive it changed is put back to its prior state (`deps-upgrade-rolled-back`), a file it did not change is left as it is, and a changed file that cannot be written back is named alone, after every other one was put back (`deps-upgrade-restore-failed`). A failure prints its chain of causes.
- `devkit dev <explain|apply|up|down|restart|status|ready|ports|graph|logs|remove>` manages repository-declared Linux development stands (`defineDevStand` from `stitchdevkit/release/dev-stand` in `devkit.dev.ts` / `scripts/dev/stand-config.ts`) by rendering ownership-fenced systemd units in `dev-stands.slice`, listing them in the settings `pause-stands` and `keep-stands`, starting roles by their `dependsOn` conditions (`started`, `healthy`, `completed-successfully` of a `job` role), restarting only the roles a change touched, answering `ready`/`ports`/`graph` as JSON, and streaming `journald` logs by role name without hand-written unit files.
- `stitchdevkit/release/desktop-dev` provides a consumer-agnostic desktop development supervisor primitive (process-group owner with zombie-safe drain, launchd driver, Vite silence/CPU/page-walk/stale-export self-healing supervision, thin macOS `.app` bundle runner with atomic swap and rollback, file-sealed restart gate, and readiness checks).
- `devkit vendored [<project-root>] [--update]` reads `.devkit/vendored-archives.json`
  (`{ "schema": "vendored-archives/v1", "archives": [{ "name", "directory", "asset": "client-{version}.tgz",
  "source": { "kind": "github-release", "repository": "owner/repo", "checksum": { "kind": "sha256sums",
  "file": "SHA256SUMS" } | { "kind": "asset-manifest", "suffix": ".manifest.json" } }, "companions"?: [{ "asset", "file" }] }] }`)
  and says which vendored archive is behind the latest release of its source; `--update` downloads it
  with `gh`, checks it against the release's sums, replaces it and points every `package.json` at it
  (then `bun install`). Anything left behind exits 1.
- `devkit quality backlog [root] [--source <dir>]` checks a backlog against its contract. A task file's
  name is its creation date and its words (`YYYY-MM-DD-<words>.md`); a name without the date is refused in any
  stage, `done/` included, as `task-name-undated`, with the hint to rename it to the date of its `created:`, since a
  `related:` reference to it would be refused as `malformed-task-name`. In a private workspace whose `.passport.json`
  names a `source` repository and whose `rules.taskEvidenceSince` is set, the file and test paths that ticked plan and
  acceptance items cite are checked in the paired source checkout, against its tree and its Git history, and then in
  the private repository itself, which has scripts and tests of its own. `--source <dir>` names the source checkout,
  otherwise it is the sibling directory named after the source repository, proved by its passport or its `origin`. A path written from the root of one workspace package (`test/x.test.ts` for
  `packages/sdk/test/x.test.ts`) is that package's when exactly one package holds it; otherwise it is refused as
  `evidence-paths-exist` with the full paths it most likely meant, for an open task, and named without being counted
  for a closed one. A source checkout that cannot be found or proved is the warning `paired-source-unchecked`, said
  once, and no cited source path is judged. Two open tasks whose titles share terms few other titles carry are the
  warning `possible-duplicate-task`, naming both: if they name one defect, keep one task, record the other requester
  in it and close the other as its duplicate.
- `inspectSelf` reads consumer evidence; `inspectConsumerGateProof` says whether the gate
  attestation still holds for the working tree; `verifySelf` executes the declared gate and binds it.
  `candidateGateProof` says whether the attestation proves a commit; naming a product release
  requires it, and the node's own gates still run.

### Bundling a program that imports DevKit

DevKit installs the StitchKit it was proven on, and a project installs its own. Side by side they are
fine; in one bundle they are two native loaders, and StitchKit refuses to package it:

```text
Native packaging of stitchkit <yours> (…) met the Darwin loader of stitchkit <DevKit's> (…/stitchdevkit/node_modules/stitchkit)
```

Put `programStitchkitProvider` first in the `plugins` of the build. Every StitchKit import of the bundle,
DevKit's included, then comes from the project's installation, whatever version each of them has:

```ts
import { programStitchkitProvider } from 'stitchdevkit/program-stitchkit';

await Bun.build({
  entrypoints: [entrypoint],
  plugins: [programStitchkitProvider(entrypoint), native.plugin],
});
```

A build that runs other builds inside needs the plugin in each `Bun.build` whose program imports DevKit, with
that program's own entrypoint. In the outer one alone it does not help, and the refusal reads the same.

`overrides` for StitchKit are not needed. An export the project's version lacks fails the build by name.

### A site of files

A site of ready files (a landing page, documentation, a showcase) is released by the same engine
as an application: `defineStaticSiteRelease` from `stitchdevkit/release`, exported as
`staticSiteRelease` from `scripts/release/declaration.ts`, with the runner an application uses.
The release runs nothing — the static supervisor, no process, one `static` target — and is
activated by switching `<runtimeRoot>/current`; the node serves the directory through that link,
so the request after the switch is answered from the new release. A declaration states how the directory is served as four properties
(`root`, `cleanUrls`, `immutablePrefixes`, `notFoundPage`) and no server configuration, the
passport places the site with a `target` and no `port`, and `createStaticSiteProbe` asks the
node's own listener for the pages and a sample of files after the switch; a refusal returns the
link to the release before. The site is built on the machine that releases it, from a clean
checkout of the commit, and the node receives only the files its serving release does not hold;
`bun scripts/release/runner.ts first-host` says, before the first release, what either machine
still lacks and how to supply it. An artifact of such a release is made for `any` machine. The whole
contract, and the takeover of a vhost somebody wrote by hand, is `docs/architecture/static-site-release.md`.

### Hosted checks

#### Public npm consumers (standard)

A consumer that installs `stitchdevkit` from public npm needs neither `.devkit/dependencies.json` nor `devkit hosted-archive`. Hosted GitHub Actions runners install dependencies from committed lockfiles (`bun install --frozen-lockfile`, plus any standalone boundary such as `scripts/release`) and then run one verification step against an out-of-band Ed25519 public key stored in the repository's Actions variables:

1. Once per repository, store the StitchDevKit release signing public key as a repository variable so the commit under test cannot modify the trust root:
   `gh variable set STITCHDEVKIT_RELEASE_PUBLIC_KEY < /path/to/stitchdevkit-release-public.pem`
2. In the workflow, after `bun install --frozen-lockfile`, run `devkit verify --signed-release` with `STITCHDEVKIT_RELEASE_PUBLIC_KEY` (or `--release-key <public-key.pem>`) and `GH_TOKEN: ${{ github.token }}` for GitHub API rate-limit headroom:

```yaml
- name: Verify signed StitchDevKit release
  env:
    STITCHDEVKIT_RELEASE_PUBLIC_KEY: ${{ vars.STITCHDEVKIT_RELEASE_PUBLIC_KEY }}
    GH_TOKEN: ${{ github.token }}
  run: bun --no-install ./node_modules/.bin/devkit verify --signed-release .
```

`devkit verify --signed-release` verifies:

- every declaring `package.json` across the root, workspaces and standalone installation boundaries (such as `scripts/release/package.json`) pins the same exact `stitchdevkit` semver version;
- every boundary's `bun.lock` (`bun.lock`, `scripts/release/bun.lock`, …) locks that exact version with one consistent npm SRI `sha512-` integrity hash and no stale entries, and every installed `node_modules/stitchdevkit/package.json` matches;
- the GitHub Release `v<version>` carries a valid Ed25519 `SHA256SUMS.sig` under the supplied external key (never falling back to an embedded key), the release's `stitchdevkit-<version>.tgz` matches the signed SHA-256 in `SHA256SUMS`, and its computed SHA-512 SRI integrity matches the hash locked in every consumer `bun.lock`.

#### Legacy `origin-suite` consumers

For legacy consumers that still carry `.devkit/dependencies.json` and install `file:.devkit/archives/stitchdevkit-<version>.tgz` from a private origin:

1. On a machine with the origin, after every `devkit consumer-update` and before the push:
   `devkit hosted-archive .`. It verifies the receipt's record and the archive as `devkit restore`
   does and uploads the archive as an asset of the release `stitchdevkit-archive` of the
   consumer's repository (`gh` must be signed in with write access to it). An archive the release
   already holds is not sent again; a repository that is not private is refused
   (`hosted-archive-repository-not-private`). Earlier archives stay in the release: a branch or
   an older commit may still name them.
2. Once per repository, the public key of the origin as a repository variable, so the hosted
   machine holds the receipt to a key the commit under test cannot change:
   `gh variable set DEVKIT_ORIGIN_PUBLIC_KEY < /etc/stitchdevkit/origin-public.pem`.
3. In the workflow, before the install, with `GH_TOKEN: ${{ github.token }}` in the step's `env`
   and `contents: read` among the job's permissions:

```bash
archive="$(jq -er '.archive' .devkit/dependencies.json)"
asset="$(basename "$archive")"
sha256="$(jq -er --arg asset "$asset" '.release.suiteAssets[] | select(.name == $asset) | .sha256' .devkit/dependencies.json)"
mkdir -p "$(dirname "$archive")"
gh release download stitchdevkit-archive --pattern "$asset" --dir "$(dirname "$archive")"
echo "$sha256  $archive" | sha256sum --check --strict
```

4. After `bun install --frozen-lockfile`, with
   `DEVKIT_ORIGIN_PUBLIC_KEY: ${{ vars.DEVKIT_ORIGIN_PUBLIC_KEY }}` in the step's `env`:

```bash
printf '%s\n' "$DEVKIT_ORIGIN_PUBLIC_KEY" > "$RUNNER_TEMP/stitchdevkit-origin-public.pem"
bun --no-install ./node_modules/.bin/devkit verify --trust-key "$RUNNER_TEMP/stitchdevkit-origin-public.pem" .
```

Step 3 asks for the asset by the exact name the receipt carries and holds its bytes to the digest
the receipt's record signs, so a release that lacks the archive, or holds other bytes under its
name, stops the run before anything is installed; no other version is taken in its place. Step 4
checks the record's signature against the variable and the archive against the record once more
(`release-foreign-key`, `release-signature-invalid`, `archive-mismatch`). No secret and no access
to another repository is involved; a revocation in the origin is not visible to a hosted machine.

`release:check` and a gate run work in a clone of the checkout. On a machine with no origin
profile the clone takes the archive from the checkout, held to the same digest, so the two steps
above are all a workflow needs; a checkout without the archive stops them with
`devkit-archive-unavailable`.

Gate attestations cover the consumer tree, declared commands, Bun version and optional
`gate.json.runtimeProbe` output. External services and global tools are outside that identity
unless the consumer declares a probe. Attestations have no time TTL: unchanged tree and runtime
identity describe the same experiment. Candidate receipts keep their separate operational TTL.

`gateDigest` is sha256 over every file `git ls-files --cached --others --exclude-standard` lists and `git ls-files --deleted` does not, minus the receipt and attestation files and the paths `gate.json.impact.excludedPaths` matches, in sorted path order: for each, the path, a NUL, `file` or `symlink`, a NUL, the bytes or the link target, a NUL (`gateInputDigest`). An attestation also names `source`: the commit and tree the gate started on and whether the files it reads differed from that tree (`dirty`); the digest decides reuse, `source` names it in git's terms. `candidateGateProof({ root, candidate, devkitVersion })` answers whether the attestation proves the commit `candidate`: a Quality witness of `devkitVersion` (or, when the candidate commit's own `.passport.json` is a minimal identity/presentation passport without local `rules`/`layout`/`source`, a consistent verified `devkitVersion` recorded across `stepResults` / `devkitVersion`), the commands and runtime declared now, stable source, and a `gateDigest` equal to the digest of the commit's own files of a checkout of the commit (`commitGateDigest`: the same files, exclusions and order, checked out from git's objects through an index of its own, so the commit's own attributes decide line endings and filters, and neither the working tree nor the repository's index is read). It answers `proven`, or `refused` with a `code` (`absent`, `devkit-unknown`, `devkit-changed`, `commands-changed`, `runtime-changed`, `unstable`, `uncommitted`, `other-commit`, `changed`) and a `reason`; a gate that ran on uncommitted changes is named with the paths the commit lacks.

Readers verify the canonical digest of the original JSON object before applying schema defaults.
A schema 1 attestation is refused as retired, a schema 2 one reads as absent; `verifySelf` writes schema 3, and does not reuse a run whose witnessed or recorded DevKit version differs from (or is unknown to) the executing DevKit.

`verifySelf` must not appear inside its own `gate.commands`; recursive entry fails immediately.

Two verifiers of one consumer never run the gate together: `verifySelf` holds `<attestation>.lock`, a file that records its owner (StitchKit `withExclusiveLock`, thirty minutes of waiting). The lock of a verifier that was killed is taken over by the next one when its process is provably gone on this machine, and the gate runs once; a live or unprovable owner keeps it and the refusal names the holder. A lock directory left by a verifier of an older suite is removed only when it is empty and the process inventory finds no verifier of this root; age decides nothing, and nobody removes a lock by hand.
An unchanged second verification returns `reused` and does not rewrite the tracked receipt.
