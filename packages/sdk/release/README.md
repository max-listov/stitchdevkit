# stitchdevkit/release

The `node` and `runtime` modules compose the exact-SHA engine and host apps evidence into
execution-node operations: catalog-bound nginx routing, federated read projections, bounded
Publish/Logs actions, exact-revision publication and fenced placement transitions. They add no
hostname-, path- or consumer-specific release logic.

Typed production release engine behind one consumer-owned command:

Isolated capability tests use `stitchdevkit/release/artifacts` (`migrateRelease`, `prepareDatabaseMaintenance`, `readDatabaseMaintenanceEvidence`);
the executable boundaries and safety limits are described in
[database maintenance](./DATABASE_MAINTENANCE.md).

```bash
bun run deploy
bun run deploy --component backend
bun run deploy --force-full
bun run deploy --actions
bun run deploy --local
bun run deploy --json
```

## Install a published deployment on an empty node

Run `deploy deployment-install` through the application's release runner (`runReleaseProjectCommand`,
or `devkit-release deploy deployment-install`) on the target node. A machine controller can invoke it over SSH. Use the owner's trusted release checkout and
normal `ReleaseDeployConfig`. It supplies the deployment, component graph, product registry and local
Git repository with the published commit and tag. The node needs an installed DevKit profile and node
identity. Provide runtime secrets through the project's configured environment file.

The artifact store supplies complete portable artifacts for this deployment. Each directory is
`<artifact-store>/<release.identity.digest>/<productRelease.target>` and contains the artifact files,
manifest and gate receipt produced by `packReleaseArtifact`. Provision the complete producer output
at this location before transport can omit files the destination already holds. DevKit selects the
latest version in the declared product unit. Pass `--version` to select a specific published version.
The selected record must name the target platform and the complete output digests for a first
install. Missing delivery bytes, an incompatible target or a publication that reuses another
release's outputs cause a refusal.
When the project declares build data, pass the same `--build-data-root` to both calls. The node
checks the supplied snapshot digests against the published release identity.

```bash
bun run deploy deployment-install plan \
  --node-id restore-node --project example-app --deployment primary \
  --environment production --artifact-store /srv/published-artifacts

bun run deploy deployment-install apply \
  --node-id restore-node --project example-app --deployment primary \
  --environment production --artifact-store /srv/published-artifacts \
  --confirm "$PLAN_DIGEST"

# Optionally provision the declared private environment file atomically via stdin:
bun run deploy deployment-install apply \
  --node-id restore-node --project example-app --deployment primary \
  --environment production --artifact-store /srv/published-artifacts \
  --confirm "$PLAN_DIGEST" \
  --environment-path /srv/example-app/state/.env --environment-stdin < prod.env
```

When `--environment-path` and `--environment-stdin` are passed together on `apply`, the path must
match the project's declared `environmentFile` with canonical non-symlink ancestors, and piped stdin
(bounded to 256 KiB, valid UTF-8 dotenv syntax without reserved engine keys) is verified against
`plan.digest` before writing. Under the deploy lock, any existing file is backed up at mode `0600`
under `<runtimeRoot>/state/runtime/environment-backups/` and the target file is written atomically
at mode `0600` before activation; if activation fails, the prior bytes are restored (or a newly
created file is removed). On `already-installed` or `plan-changed`, the environment file is left
untouched. Secret bytes are piped only in memory and never written to plans, approval files,
attempts, receipts or logs.

Each call writes one `deployment-install-result/v1` JSON object to stdout. Diagnostic output goes to
stderr. A `planned` result includes the target and runtime root, release version and SHA, artifact
identity and content digest, and the actions selected by the component planner. A `null` port in
`plan.actions.ports` means the node allocates it at apply time. `plan.digest` confirms this exact plan.
The preview reads the source, artifact and target state without issuing any bindings or creating a
candidate. The digest binds the resolved project data and checksummed runner. Project callbacks
used for planning are read-only and send diagnostics to stderr. Keep their behavior in the
committed runner, with changing inputs expressed in the project declarations.

Apply rechecks the plan before opening the deploy lock and again while holding it. A fresh runtime
may gain its lock files and their directories during acquisition. Apply preserves existing lock
modes and contents during confirmation. The node checks the root and all requested ports under
the ownership locks before writing either claim. The ordinary runner retains its checked closure,
adopts the confirmed files, verifies activation and reads back `current`, the lifecycle receipt, the
accepted runtime manifest and the catalog entry. `installed` and `already-installed` include the
observed version, SHA, artifact and content digests, invocation ID and catalog revision.
`apps list --json` shows the deployment identity, active SHA and observed published version.
The installed runner's `active-runtime-manifest-read` also exposes the accepted manifest for
that SHA. `apps deployment-root <project> <deployment> <environment> --json` reads the node's
assigned root for a deployment, including one issued to a project without a declared path.
`apps deployment-root-relocate <project> <deployment> <environment> --to <runtimeRoot>` relocates a
retired deployment's recorded runtime root in `deployment-roots.json` and aligns its inactive
observation checkpoint under canonical locks (with rollback on index write failure and idempotent
crash recovery) without manual registry edits.

A refusal has `status: "refused"` and `code`. `plan-changed` returns the supplied `confirmedDigest`
and a `currentDigest` when the inputs still yield a plan. Run `plan` again and confirm its displayed
result. Exit codes are 0 for a plan or verified installation, 1 for an unavailable plan, a stale
confirmation or a failed installation, and 2 for invalid arguments.

## Bootstrap host-apps on a fresh Linux node

Install the verified public release and initialize the host apps surface
(`/etc/stitchdevkit/apps-profile.json`, `stitchdevkit-node-read.service`, update timer, and
`/usr/local/bin/{apps,devkit,...}`) in one command without creating a temporary JSON file or editing
the profile by hand:

```bash
curl -fsSL https://github.com/max-listov/stitchdevkit/releases/latest/download/install.sh | sh -s -- \
  --bootstrap-host-apps \
  --node-id example-node \
  --environment production \
  --profile systemd \
  --adapters systemd,pm2 \
  --observed-pm2-scope /root/.pm2:0
```

`devkit-apps-install --help` prints all supported options and exits `0`. Repeatable
`--observed-pm2-scope <abs-pm2-home>[:<uid>]` writes `observedScopes.pm2` directly into the node
profile (preserving other `observedScopes` entries such as `launchd`), and `--github-releases <owner/repo>`
(with optional `--update-public-key` or `--update-root-public-key`) writes `surfaceUpdateSource`
inline without `--update-source-declaration`.

## Environment of custom PM2 commands

Custom handoffs use `pm2CliEnvironment` from `stitchdevkit/release/adapters` for the
environment passed to the PM2 CLI. It retains only the caller's `PATH`, `HOME` and
`PM2_HOME`, resolving the native account home when needed. Add captured activation
values explicitly: `{ ...pm2CliEnvironment(), ...activationEnvironment }`.
Do not merge `Bun.env` back into that object: PM2 merges the CLI environment into apps.
The application's declared environment belongs in its generation's ecosystem `env`;
the helper does not remove keys already retained by PM2 during a reload.

## Temporary PM2 registrations

Custom target-binding handoffs can declare `temporaryProcesses` with exact physical
names and a raw PM2 inventory capability. The release controller checkpoints native
registration identity and confirms absence after cleanup. Resident `node-targets-read`
returns the typed `temporaryProcesses` history, including evidence-bound historical
`reconciled-absent` records. Missing history stays unavailable; a name suffix never
proves retirement. See [the lifecycle contract](./PM2_TEMPORARY_PROCESSES.md).

## Wire services of a PM2 process

The application declares what it serves through the ordinary project contract:

```ts
import { defineReleaseProject, WireServiceSchema, type WireService } from 'stitchdevkit/release';
import { createPm2Supervisor } from 'stitchdevkit/release/adapters';

const wire: WireService = WireServiceSchema.parse({
  id: 'example.api',
  descriptor: 'dist/wire/descriptor.json',
  endpointPath: '/wire',
  socketEnvironment: 'APPLICATION_WIRE_SOCKET',
});

const project = defineReleaseProject({
  ...declaration,
  processSupervisor: createPm2Supervisor(),
  processActivation: { targetBindingStrategy: 'disruptive' },
  processes: [{ ...backend, outputs: ['dist'], wireServices: [wire] }],
});
```

`declaration` and `backend` are the application's existing project and process declarations.
The application listens on the supplied socket variable with a private mode from creation,
for example an application startup umask of `0077`. It closes the listener during its ordinary
graceful stop. The descriptor must be a canonical relative path inside an immutable output,
outside every runtime state path. Service ids and socket variables have one process owner;
engine, database, fixed process and node-worker environment names cannot be reused.

A service served by an installed package (a kit) is asked for by the package name alone:
`wireServices: [{ kit: 'example-kit' }]`. The kit declares the rest in its own `package.json`, under
`stitchdevkit.wireService` (`WireKitManifestSchema`):

```json
"stitchdevkit": {
  "wireService": {
    "serviceSuffix": "campaigns",
    "endpointPath": "/wire",
    "socketEnvironment": "EXAMPLE_SOCKET",
    "descriptor": { "bin": "example-kit", "args": ["descriptor", "{projectId}", "--out", "{out}"] }
  }
}
```

The service is `<project id>.<serviceSuffix>`; `projectId` beside `kit` names another project (one
more tenant of the same kit). The kit is read from the release a generation runs, as Node resolves it
from the process `cwd` up to the release root, never from the operator's checkout. The build runs the
named `bin` of the installed kit and writes the descriptor to `<output>/.wire/<service>.json`, inside
the output that holds the process executable. Before the candidate is sealed every descriptor the node
will declare is read where the node will read it: a kit that is not installed, a manifest Wire would
refuse, a failing command, a descriptor naming another service or an output carried over without it
stops the release (`wire-kit-*`, `wire-service-descriptor-*`, `wire-service-refused`). A process a
selective release leaves running keeps the output of the release that built it, and its descriptor
is read in that release; the candidate holds no copy of that output.

A development stand that runs the kit's service outside a release declares it with one command,
from the same manifest and the same descriptor command:

```text
node-service-declare --kit example-kit --project my-app [--from <dir>] [--descriptor-root <dir>] [--socket <path>] [--wait-socket-ms <ms>] [--check]
```

The service is `<project>.<serviceSuffix>` and its endpoint path is the manifest's, so `--service`,
`--descriptor` and `--endpoint-path` are not given with `--kit`. The kit is read from
`<from>/node_modules` (the current directory by default) and never from above it. The command runs the
kit's descriptor command, writes `<descriptor-root>/.wire/<service>.json` (`--from` by default), reads it
back the way a release does, and declares it from the node's `wireServices` policy. The socket is
`--socket`, or else the variable the manifest names in `socketEnvironment`, which is the one the stand
starts the service with. `--check` still runs the descriptor command and writes nothing on the node; like
every declaration it needs the service already listening on its private socket.

The node supplies callers, namespace policy, ceilings and the Wire configuration through its
installed profile. Project source supplies none of those. The default adapter uses one rooted
node context for profile, service files and configuration; a profile outside that selected context
is refused. An embedding node may provide an explicitly owned `wireServiceDriver` to
`createPm2Supervisor`; an application needs no callbacks or second release engine.

The socket path is stable for the immutable SHA, issued deployment state root, process and full
service declaration. It stays under `stateRoot/runtime/wire`, in owned private directories;
the complete pathname must fit 103 UTF-8 bytes. Unsafe directories or existing socket leaves,
unproven output bytes, missing policy, foreign publication and overlapping routing refuse the
transition. A new listener has 30 seconds to accept a bounded payload-free connection;
that proves transport availability, while ordinary application probes prove product readiness.
Health after activation also asks the node's wire agent (the socket the profile names in `releaseLifecycleTransport.socketPath`)
about each declaration: a service is healthy only when the agent reports it `loaded`. The check waits
up to 7.5 seconds for the agent's next re-read, then fails with the agent's own reason; an agent that
cannot be asked is `unknown`, not healthy.

Publication follows canonical PM2 readback and precedes the current-link switch. Stop and
replacement withdraw the authenticated predecessor; partial publication removes only the
candidate's own bindings. Automatic rollback restores the retained descriptor and socket through
the same activation path. Selected same-SHA activation can repair a missing declaration without
restarting the process; unselected services receive no publication writes. Retirement authenticates
retained metadata and outputs even after the PM2 row disappeared, so a failed withdrawal can retry.
Every mutation compares the expected socket, endpoint and canonical descriptor digest under the
same per-service node lock. A successor owned by another generation is preserved and refused.

These guarantees cover DevKit-controlled replacement, maintenance, recovery and retirement.
An external PM2 stop or crash does not run library callbacks; Wire status reports the observed
socket. An exact already-stopped row can be reconciled without claiming a clean exit. An errored
row, stale socket or unproven instance requires explicit repair; the adapter does not unlink an
unknown socket or weaken the existing partial-start and stop-exit guards.

## Gate attestation of a candidate

`deploy` and `deploy prepare` name a product release (a tag, a version commit, a push) only for a commit the consumer's own gate proved: run `devkit-verify --gate .` on the commit the release carries, with the DevKit that deploys, then deploy. Before its first write naming asks `candidateGateProof` from `stitchdevkit`; without the proof it refuses with `release-gate-unproven: <code>: <reason>` and writes nothing. `release:check` does not write the attestation. The dist README states how the proof is judged.

A calendar release whose delivery changed since the tag of its manifest version takes its notes from `## Unreleased` (shared text and the `### <component>` parts of what it delivers, judged as the node judges notes). When the target deployment does not contain the superseded tag (`lacks` or `none`), naming performs one bounded read-only check against the deployment's registry, lifecycle receipt, active control and archived attempts: if those four records prove the superseded version attempted deployment and failed before serving (`failed-unserved`), naming automatically carries its notes forward into the next calendar version (merging preambles and deduplicating `### <component>` sections while removing the dead version heading) and records `carriedNotesFrom` on `PreparedProductReleaseSchema` and the `release.named` progress event. Otherwise — including rolled-back (`verified`) versions, in-flight runs, `abandoned` attempts, `manual-required` or `unavailable` recoveries, `attempted`/`published`/`unknown` runtime publication, pre-admission failures with no recorded attempt, `actions` mode, unreadable node state, unclosed code fences, synthetic `Publish selected components:` sections or duplicate `release-tasks` blocks — naming refuses fail-closed with `product-notes-missing-or-ambiguous: <next> — …` before the first write and before the gate is asked. Offline `release:check` warns (`⚠`, `notes: 'superseded'`) when `## Unreleased` is empty and the superseded section holds carriable notes so `devkit-verify --gate .` does not block a post-failure fix commit, and refuses when no carriable notes exist; it has no component selection, so it judges the whole `## Unreleased` section. The same composition over an unchanged delivery is `unchanged` on the tagged commit; only another composition of the same delivery may be named with a `Publish selected components` section.

If a calendar release stopped before it served without recorded deployment attempts (or under `--actions`), moving its complete tagged notes back under `## Unreleased` and committing the edit still lets the next deploy name a new version, even when no shipping files changed. Run the consumer gate on that commit. The next version takes the notes for its selected components. The original tag keeps its commit.

A direct or local deploy after an ordinary documentation commit can still deliver the tagged release. The node checks that the advertised branch descends from that tag and still delivers the same content. Hosted workflows require the selected SHA at the tip of the published branch. If the branch has moved past the selected tag, the dispatcher reports both SHAs before starting a workflow and suggests `deploy --direct`.

For a source build, naming reads the committed `.devkit/dependencies.json` at HEAD. Direct, local and
dispatched deploys and direct prewarm check the receipt of the exact commit they will deliver.
The receiving node proves the matching signed release record, its revocation status and the
size and digest of the named archive using its approved origin. A
`release-target-origin-unavailable` refusal names the node, version and failed check. Synchronize
that node's signed origin and retry the same source. Restore verifies the archive again when it
uses it. No-op deploys, rollbacks and deliveries of already built artifacts bypass this check.

Before a hosted product deploy, run `deploy prepare` with the same component selection from a
machine with access to the target. It publishes the exact branch revision and tag in a single
Git push. The hosted workflow uses that prepared revision and checks the origin before sending
source, including in its prewarm step.
If the push fails after naming, repeat `deploy prepare` on the same source. It rechecks
admission before publishing the existing tag and branch. The hosted dispatcher uses the tagged
composition for an implicit selection, and the workflow checks its plan against the tag.

## Build admission progress

The terminal and `release-progress/v1` share the build guard's `build.admission` events.
`notice.status` is `waiting`, `admitted`, `refused` or `cancelled`. Waiting and refusal give
the capacity or serving-headroom reason. A queued guard reports each observed change of reason.
The refusal names the last observed constraint. The guard measures the admitted and refused waits
as `notice.waitMs`. `commandId` links these records to `command.started` and `command.finished`
after admission. A free slot emits admission with a zero wait. Stage results account for
queue time separately from command work.
An interrupted build whose guard never measured completion has no `durationMs` and counts
in `prepareCommands.unmeasuredCount`. A queued cancellation carries its outcome without a
duration. Local and direct readers check the invocation and SHA before reading a stage log.

## What ships is the accepted candidate

`recordCandidateBytes({ root, files })` records an accepted candidate as `candidate-bytes/v1`: each release file's normalised relative path and the sha256 of its bytes. Before publishing, `compareWithCandidate({ candidate, root, files })` answers `match` (with the file count), `differs` (each file named `changed`, `missing` or `unexpected`) or `no-candidate`; no candidate, or one that names no file, is never a match. Where the record is kept is the consumer's choice.

## Declared port allocation and recovery

The engine fetches and verifies the exact source commit before reading `.passport.json` or
assigning node roots/ports. Missing Git objects, malformed declarations and unreadable passports
refuse; a valid passport without placements permits allocation. Retained deploy/rollback use
sealed local sources without a fetch.

Recover a proven incorrect allocation through the consumer deploy command:

```bash
bun run deploy recover-deployment-reservations \
  --sha <serving-sha> --request <uuid> \
  --expected-revision <revision> --expected-digest <raw-registry-sha256>
```

`recoverDeploymentReservations({ project, request, nodeContext })` is the node-local API;
`recoverServingDeploymentReservations({ config, request })` is the SSH transport. The owner
derives destination ports from the exact serving passport and proves runtime ownership,
activation and live canonical processes before one atomic registry correction. Each declared
port must match the bounded live process environment and any sealed binding value. A port
reported by the process can override its absent or different value in the raw ENV file; when
the snapshot does not report that port, the raw file must prove it. A desired or sealed port
alone is insufficient evidence of the effective value.
It refuses other owners, occupants, leases, stale evidence and quarantine. It neither changes
runtime/ENV nor executes SQL, activation or retirement. A separate checksum-bound journal records
the prepared intent and proven commit; the public receipt is independently readable under
`deployment-reservation-recoveries/receipts`. Retry with the same UUID finishes an interrupted
commit or restores missing delivery evidence without another correction. The port registry keeps
its v1 wire format so retained runners can still read it. A later registry writer settles a proven
interrupted commit before replacing its byte witness; unproven drift refuses recovery.

## Publication candidate observation

Tag-driven package publishers can project an explicitly declared candidate, hosted CI attempt and
registry publication into the existing durable publication journal. The installed command is a
one-shot reconciler; a system timer owns cadence and restart, while the checkpoint and opaque journal
cursor own recovery.

The operator fixes policy and identity in `/etc/stitchdevkit/publication-observers.json`:

```json
{
  "schema": "publication-observers/v1",
  "observers": [{
    "policy": {
      "schema": "publication-observer-policy/v1",
      "id": "package-stable",
      "provider": "github-release",
      "publicationAuthority": "provider-registry",
      "repository": "owner/package",
      "ciWorkflow": "ci.yml",
      "publicationWorkflow": "publish.yml",
      "pollIntervalMs": 10000,
      "staleAfterMs": 60000,
      "maxBackoffMs": 300000
    },
    "identity": {
      "schemaVersion": 1,
      "kind": "publication",
      "projectId": "package",
      "registry": "github-release",
      "packageName": "package"
    }
  }]
}
```

Declare before dispatching hosted CI, then reconcile on the declared cadence:

```bash
publication-candidate declare --observer package-stable --version 1.2.3 --tag v1.2.3 \
  --sha 0123456789abcdef0123456789abcdef01234567 \
  --run 123e4567-e89b-42d3-a456-426614174000
publication-candidate reconcile --observer package-stable
# After an explicitly requested provider rerun has completed:
publication-candidate reconcile --observer package-stable --refresh-settled
publication-runs-read --limit 20
```

All GitHub transports declare only CLI configuration discovery (`GH_CONFIG_DIR`,
`XDG_CONFIG_HOME`, `HOME`, `AppData`), `GH_HOST` and the documented regular/enterprise token
overrides. Existing credentials stay in their CLI store; unrelated environment and debug
variables are excluded. Prompts/update notices are disabled, calls retain the 15-second deadline
and 1 MiB output limit. Timeout and output-budget refusals name their distinct bound; the
observer also names the failed endpoint. Authentication refusal cannot become successful authority.

CI, publication workflow and registry evidence remain separate. A successful workflow without an
exact published tag is still running, provider loss is typed as stale/unavailable with bounded
backoff, and retries preserve run-attempt identity without duplicating durable transitions. A policy
whose authority is `internal-origin` deliberately refuses the GitHub adapter: an optional mirror is
never promoted into canonical release authority.
Declaration and reconciliation take one per-observer kernel lock across their complete
read/observe/journal/checkpoint transition. The timer can stay active while a new candidate is
declared; an in-flight observation cannot restore an older terminal checkpoint afterwards.
A failed or cancelled run settles only after the policy's optional `rerunWindowMs` (default
30 minutes, 0 settles at once) has passed since it failed: a rerun attempt inside the window is
observed and becomes the answer, the failed attempt stays in `priorAttempts`, and waiting is polled
at half the freshness budget.
Ordinary reconciliation never polls a settled candidate. A registry-authority observer still looks for
a release nobody declared, but at most once per policy `maxBackoffMs` (five minutes by default; the
last attempt is kept in `coordination/<observer>.discovery.json`, and a failed read counts as an
attempt), so a timer firing every poll interval costs a settled observer no provider call. A
`reconcile` tick that has nothing new to say (`settled`, or a poll not due yet) writes one
`publication-candidate-state/v1` line, not the checkpoint. `--refresh-settled` is an explicit
one-shot provider read for a rerun, including before the next scheduled poll: it retains earlier attempts under the same run and invocation,
appends only changed evidence, and immediately settles a terminal answer again.
Known later runs refresh by run identity without replacing the successful primary run. Their
older attempts are kept in `priorAttempts` with available job evidence; match those entries by
both `runId` and `attempt`.

Deployment identity cutovers seal an owner-journal cursor boundary in the committed receipt.
Historical events keep their original identity and evidence references. The owner can preview
and atomically recover pre-existing identity-mismatch controls using:

```bash
apps observation-cutover-preview RECEIPT_UUID
apps observation-cutover-recover RECEIPT_UUID PREVIEW_DIGEST
```

Recovery requires a matching catalog, committed receipt and provable owner records. A receipt
without a sealed journal boundary additionally requires the retired source checkpoint. Both
commands are local owner operations; remote readers receive no write grant. Install 0.169.0
or newer on every writer of that node's observation index before recovery.

An unavailable source remains an explicit journal barrier until its owner restores it or
completes `deployment-retire`. Retirement clears `routes.json` inside step `route`, handles
`static` targets without failing process teardown, supports fail-closed `--remove-data yes` with
preflight path-safety verification, and ends accepted source membership when a first attempt never
entered the application catalog. A completed matching owner receipt yields
`resolved-control` at the original cursor; history and consumer checkpoints are preserved.
Source absence alone does not imply retirement. Custom native node profiles keep observation
state under their own node state root, unless an observation root is explicitly supplied.

Probe retries are executable contracts: a factory's total retry budget includes every declared
per-attempt timeout, every backoff and bounded scheduling allowance. The Telegram probe keeps its
10-second request bound while allowing all three declared transient attempts; authentication and
HTTP contract failures remain terminal.

Linux installations publish the descriptor generated from the exported StitchKit observation
contract at `/usr/local/lib/stitchdevkit/apps/devkit-node-observation.json`. StitchWire binds that
owner-owned file to the private Unix HTTP ingress at
`/run/stitchdevkit/node-observation.sock` + `/v1/node-observation`; the descriptor itself grants no
access. The same resident process serves it and the local reader, so five equivalent remote reads
share one owner operation instead of spawning readers or multiplying collection.

Derived files are judged by `devkit-quality check` in the gate rather than rebuilt by the release;
`generatedEvidence` and `snapshot.refresh` are refused with `generated-evidence-retired`.

The consumer owns `package.json`, a thin `deploy.ts`, and declarative project topology. DevKit
owns exact-SHA planning, immutable preparation, gate/build/probe dependency waves, output reuse,
candidate sealing, database-impact boundaries, selective PM2/systemd activation, rollback, independent
fresh verification, durable locked cleanup and typed receipts.

## Host application logs

The installed command has one host-selected profile and one command surface:

```bash
apps                       # live TUI on a TTY
apps list                  # one stable snapshot
apps top
apps logs <app>
apps failures <app>
apps restart <app>
apps doctor
```

Linux production defaults to authoritative `systemd`. Development Linux may be installed
with `devkit-apps-install --profile pm2`; macOS defaults to the same transitional
PM2 adapter and installs user-owned bytes under `~/Library/Application Support/StitchDevKit/apps`
plus `~/.local/bin/apps`. PM2 selectors resolve only from the current fixed `jlist`; logs and restart
cannot select a command, path or process absent from that snapshot, and restart rechecks exact PM2
instance identity before mutation.

A mixed Linux node keeps canonical selector and revision authority in the host catalog while
delegating a declared PM2 target to the bounded PM2 control adapter. The adapter receives only the
manifest-owned process name and verified immutable release binding, fences the exact PM2 instance,
and never accepts a caller-selected PM2 id, command or path. Systemd targets remain exclusively on
the systemd driver.

On Linux, a node-surface upgrade adopts `systemd` with the bounded
`systemd,pm2` adapter set when its durable catalog already contains registered
deployments. This transition preserves node-owned profile and origin bindings, restarts only the
resident reader, and never restarts PM2 applications. A populated catalog left behind a global
transitional profile is a typed `catalog-bypassed` degradation rather than a healthy snapshot.

Every `hostApps` continuous systemd target must declare `operator.boot`: exact unit fragment
SHA-256, release-relative executable/cwd, state-relative environment file and a bounded loopback
probe. Project validation and catalog registration both refuse an incomplete new binding. Reboot
reconciliation starts only a fully proven binding; retained legacy rows report
`migration-required`, while scheduled/non-systemd rows report `not-boot-owned` and are not started.

An already delivered runtime-manifest inventory can be verified without importing a collector or
transport:

```ts
import { verifyCompatibleRuntimeManifestInventory } from
  'stitchdevkit/release/read-only/wire-client';

const verified = verifyCompatibleRuntimeManifestInventory(receivedJson);
if (verified.status !== 'ok') {
  // Handle typed owner outcome, future schema/field or digest mismatch.
}
```

The verifier hashes the original inventory and embedded manifests before projecting supported
historical omissions. It never discovers a path, opens a file, runs a command or weakens the strict
writer schema. Current and historical supported shapes return one current inventory projection;
additive fields/future versions, malformed values and manifest/revision tampering remain distinct
typed outcomes.

Process activation snapshots likewise carry explicit clock evidence. PM2 start values are
`unix-epoch/milliseconds`; systemd values are `monotonic/microseconds` plus the Linux boot id.
`readCompatibleProcessStartTime(snapshot)` returns old receipts without metadata as typed unknown,
never as a fabricated wall-clock date.

The installed `apps` command reads only log sources declared by targets in the fixed host catalog's
current active runtime manifests:

```bash
apps logs project/deployment/production/target --lines 100 --json
apps logs project/deployment/production/target --cursor hal1_<opaque> --json
```

`host-apps-log-slice/v1` success returns the exact target identity, active release SHA, catalog
revision, bounded lines/bytes and a new opaque cursor. The token is durable for 15 minutes and is
bound to that identity, release and declared source. Resume loss is a typed `gap`; an unknown token
or unavailable active source is `unavailable`; elapsed capability lifetime is `expired`. There are
no unit, path or command options: those values remain owner-resolved implementation details.

## Host application failure events

Fast systemd failures can recover between two snapshots. The installed operator preserves those
terminal transitions and the following invocation in a separate durable lane:

```bash
apps failures project/deployment/production/target --limit 100 --json
apps failures project/deployment/production/target --cursor haf1_<opaque> --json
```

`host-app-failure-event-slice/v1` is bounded to 1,000 records/1 MiB and binds every event to the
stable app identity, exact release SHA, catalog lineage, unit-binding digest and systemd invocation.
Kinds are `oom-kill`, `terminal-failure`, `new-invocation` and `unverifiable`. Cursor expiry,
retention loss, corrupt evidence and catalog/release changes are typed. Only an active-catalog
selector and opaque resume token are public; unit names, paths, journal cursors and commands are not
accepted.

`createSystemdSupervisor({ processes, targetBindingHandoff? })` from `stitchdevkit/release/adapters` binds every release process to one explicit `.service`
unit. The adapter reads machine fields with `systemctl show`, writes the exact SHA/root environment
to `systemdBindingEnvironmentFile(stateRoot, processName)`, orders multi-process stop and start
waves by `dependsOn` (rendering sorted `After=<depUnit>` directives without `PartOf=`/`Requires=`),
restarts only selected units and proves the live process environment, cwd and declared executable
(kernel executable or absolute argv) through `/proc` before activation can succeed.
An unmanaged consumer-owned unit must load that environment file and launch directly from
`DEVKIT_RELEASE_ROOT`. For an exact reboot-safe binding, add `boot` to the process binding with a
fixed absolute non-shell `launcher`, fixed `args`, `user`, `group`, optional `logLifecycle`
(for example `DEFAULT_MANAGED_LOG_LIFECYCLE`) and loopback `probe`. Prepare then
seals a deterministic revision-bound unit and derived digest into the release. An optional strict
`policy` adds `memoryHigh: 'memory-max'`, `memorySwap: 'disabled'`, bounded `tasksMax`, fixed
`oomPolicy: 'stop'`, `killMode: 'mixed' | 'control-group'` (`mixed` by default for a managed application) and a typed `always | on-failure` restart with a
bounded delay. No raw directive name or value is accepted. Activation verifies, atomically installs,
reloads, enables and restarts only that declared unit, restoring its previous bytes and process
binding on failure. Linux account creation remains host provisioning. Wildcard, caller-selected unit
paths and manager-wide process operations are outside the adapter contract.
The built-in systemd lifecycle is disruptive; for real zero-downtime overlap under systemd, pass
`createSystemdTargetBindingHandoff(...)` (using `observeSystemdStandbyUnits(...)` for standby
readback) as `targetBindingHandoff` (or `systemdTargetBindingHandoff` on
`defineManagedApplicationRelease`). See [`docs/architecture/systemd-migration.md`](../../../docs/architecture/systemd-migration.md)
for the complete single-process, multi-role, zero-downtime and DEV stand migration guide.

An existing PM2 process from before engine adoption is accepted only when both release SHA and
root metadata are absent. Its first canonical cutover uses the explicit disruptive reconcile;
partial/corrupt metadata and zero-downtime adoption of an unknown binding fail before mutation.

For an authenticated retained PM2 generation with an unknown or too short
live stop budget there is a separate
[predecessor maintenance contract](./PM2_PREDECESSOR_MAINTENANCE.md), included in the SDK.
It explicitly interrupts the work of the previous program and restarts it with a sufficient window;
the next deploy passes the ordinary admission. Maintenance accepts no unbound
processes and does not run the candidate's code.

For a real PM2 overlap, pass `createPm2TargetBindingHandoff(...)` as the supervisor's
`targetBindingHandoff`. The project declares generation-scoped candidate start/inspection,
readiness, optional warmup, routing, and final canonical start/inspection. DevKit enforces:

```text
old canonical serving
→ candidate ready/warmed
→ traffic verified on candidate
→ old canonical stopped
→ final canonical target ready/warmed
→ traffic verified on final
→ candidate removed
```

The final inspection is mandatory: temporary generation snapshots are never accepted as
`evidence.after`. Warmup URLs are project policy; placing them in `warmCandidate`/`warmFinal`
gives them a guaranteed pre-switch position without teaching the generic engine application
routes.

```ts
import path from 'node:path';
import { runReleaseProjectCommand } from 'stitchdevkit/release';
import * as declaration from './project-config';

await runReleaseProjectCommand({
  declaration,
  projectRoot: path.resolve(import.meta.dir, '../..'),
  args: Bun.argv.slice(2),
});
```

A consumer-owned durable outbox can attach to the exact typed terminal result by exporting
`deployObserver` beside `afterVerifiedDeploy` in its release declaration, without wrapping the
release pipeline or parsing stdout:

```ts
export const deployObserver = {
  terminal: (result, transition) => releaseOutbox.append(result, transition),
};
```

Native verification reports and operator results share `ReleaseVerificationOperationSchema`.
The measured operations are `database`, `output-integrity`, `process-stability`, `probes`,
`logs` and, when public probes are declared, `public-probes`. Deploy, rollback, formatting and
lifecycle projection preserve the complete operation list and its nonnegative integer durations.
Unknown IDs and negative durations are rejected; explicit empty lists remain valid.

### Read a completed native attempt

If a native attempt finished but the operator failed to serialize or observe its result,
read the retained facts using the exact SHA, attempt UUID and invocation UUID:

```bash
bun run deploy result --sha <40-hex-sha> --attempt <attempt-uuid> --invocation-id <invocation-uuid>
```

The command uses the configured SSH host. `--local` reads the configured local runtime instead;
`--json` emits one `release-terminal-result/v1` document. This read has no prepare, launcher,
mirror or terminal observer and accepts no `--result-file`: the original operator result and
failure remain untouched. It does not rerun SQL, probes, activation or process restarts. Exit 0
means the exact native attempt is proven verified, not that the original operator command succeeded.
A failed archived attempt is returned as `status: 'failed'`, `association: 'failed-attempt'`
with its native activation checkpoint, recovery steps, database and availability evidence.
It requires no success receipt or verification report; the CLI returns a failing exit code.
The SDK returns a discriminated union. Inspect `status` and `association` before reading the evidence.
Missing historical measurements remain `unavailable`; an explicit `not-measured` observation
and an `incomplete` sample count keep their original meaning.

```ts
import { readReleaseTerminalResult } from 'stitchdevkit/release';

const evidence = await readReleaseTerminalResult({
  config: releaseDeployConfig,
  request: { sha, attemptId, invocationId },
});
```

Verified deploy and auto attempts return `association: 'receipt-bound'`. The reader checks the
exact archived attempt against the lifecycle receipt and its frozen `verificationReport`.
Verified manual rollbacks return `association: 'rollback-attempt'` with `receipt: null`.
`attempt.rollback.retainedAttemptId` identifies the activation attempt, and `verification` holds
the current operator's report. Later changes to the latest verification projection leave both
forms of archived evidence intact. The read requires complete, matching terminal evidence.
Use `deploy verify` to run a new standalone verification.

The observer is called once for success, no-op, rollback or failure and is fail-open: its error is
reported but cannot change the release verdict. Verified results and receipts expose the actual
typed `processActivation` matrix. Observation writers project it as `release.verified/v4` while
retained v1/v2/v3 records remain readable.

### Release intent and work-item evidence

A deploy may attach one bounded human-authored declaration with
`--release-intent-file <file>`. The operator-side file uses a versioned schema: purpose is
explicitly `declared` or `not-provided`, and work items are explicitly `declared`, `none`, or
`not-provided`. The declaration is sealed by canonical digest before transport and travels inside
the checksummed release artifact; production accepts only the artifact-owned
`release-intent.json`, never a caller-selected production path.

Each work item carries stable `projectId`, `repositoryId`, `workItemId` and an immutable snapshot
(`revision`, content digest, lifecycle state and capture time). `locator` is optional navigation and
does not define identity, so moving a task between lifecycle folders does not create a different
work item. Component and process associations use existing declared ids and remain partial: an
unselected process keeps its current activation epoch.

`schemaVersion: 2` additionally requires `workItemTransitions`. `unknown` means no producer can
assert an interval; `incomplete` carries the known interval and reason (`missing-predecessor`,
`partial-coverage` or `source-unavailable`); `complete` is the only state in which an empty event
array proves zero transitions. The interval names an epoch and binds exact predecessor/current
`release-identity/v1` values, so repeated SHAs with different declared inputs remain distinct.

Each `created` or `resolved` event carries producer-authored time, stable work-item identity,
immutable snapshot revision/hash and provenance. Its `work-item-transition-*` identity excludes the
optional locator, so an inbox-to-done rename cannot create a second event. Events are unique,
canonically ordered and inside the declared interval. A resolved snapshot outside the list is not a
transition in this epoch; a transition is not delivery; partial component/process associations do
not become whole-release completion. The sealed neutral example is
`templates/consumer/release-intent-epoch.json`.

The running attempt records the relation as `intended`; only a verified receipt records
`delivered`. Both are bound to invocation id, attempt id, exact source SHA and candidate/change-set
digest. A resolved work item is therefore not inferred to be delivered, and repeated delivery of
the same SHA remains two invocations. The receipt's opaque digest reference binds the delivered
relation to exact immutable bytes in `release.verified/v4`; bounded receipt reading is the only
replay surface and never scans Git or a task store.

Process timing follows the same rule. `activatedAt` is activation completion. A zero-downtime
handoff additionally records observed traffic switches and old-process stop timestamps. An adapter
that cannot observe one leaves the timeline `null`; verification time and stage duration never
stand in for it. A failed activation retains its partial timeline and activation evidence in the
lifecycle attempt instead of rewriting the outcome as “nothing changed”.

A consumer submits the human-authored input on the operator side and later follows only the opaque
reference emitted by the node feed. The release observation, receipt and log reads are operations on
the `devkit-node-observation` contract rather than installed commands; the maintenance receipt has
no contract route yet and is still one:

```sh
bun run deploy -- --release-intent-file .release-intent.json
node-maintenance-receipt-read --reference nmr1_<opaque>
```

Every successful current supervisor activation carries `activation-set/v1`, a canonical digest of
the logical release SHA and the complete exact per-process binding matrix. It gives a mixed runtime
one stable name without hiding the individual SHA/root/output bindings. Completed durable cleanup
prints an `nmr1_*` reference; the maintenance reader resolves it through fixed registered roots and
never accepts a caller-selected filesystem path. Missing references and retired activation shapes
fail closed; there is no compatibility alias or fallback reader.

`bun run test:conformance` is the promotion proof for mixed generations. It
runs the exact full/selective/maintenance/rollback/reactivation lifecycle plus exact application
restart and resident-reader binary restart, then emits one content-bound
`mixed-generation-conformance/v1` receipt. Root `bun run gates` requires this receipt.

The resolved receipt bytes contain the exact delivery binding (excerpt):

```json
{
  "releaseIntent": {
    "status": "bound",
    "delivery": {
      "relation": "delivered",
      "invocationId": "<uuid>",
      "attemptId": "<uuid>",
      "sha": "<40-hex>",
      "changeSetDigest": "<64-hex>"
    }
  }
}
```

The read result is typed as `resolved` plus the existing bounded receipt outcome (`ok`,
`oversized`, `expired-retention`, digest mismatch, or invalid receipt). Neither command accepts a
runtime path, task-store path, or shell fragment.

The project declares which transport a bare `bun run deploy` takes:

```ts
transport: { default: 'actions' }   // omitted → 'direct'
```

`actions` dispatches one workflow run and watches it: the run executes the planned gates on its
own exact-SHA hosted checkout, then calls the same deploy entry with `--dispatched`, which stages
the checksummed runner/source/plan bundle over SSH exactly like `direct` — plus the run's own
gate evidence. `direct` transfers that bundle straight from the operator's machine; `--local`
stages it into an ephemeral root on the production host. Every mode calls the same internal
`auto` state machine and returns `ReleaseCommandResult`; `--result-file <path>` additionally
writes that result as JSON for CI summaries.

A dispatched run never pushes: its token is read-only, so it verifies that origin already names
the exact SHA and refuses otherwise. It also refuses to run outside the Actions run that owns it
(`GITHUB_RUN_ID` is required). The canonical single-run workflow ships as
`templates/consumer/deploy.yml`.

On a fresh hosted checkout the workflow restores the receipt's archive from the approved
origin artifact before the frozen install. The runner verifies the signed record with the
configured public key and checks the archive digest. It keeps the downloaded origin and
bootstrap configuration under `RUNNER_TEMP` so the checkout stays clean for planning and prewarm.
A product dispatch checks the published annotated tag and carries its selected components
through the workflow input.

For a project that accepts workspace snapshots, `--actions --dirty` publishes the captured
commit under `refs/devkit/snapshots/<sha>`. The workflow's optional `snapshot` input carries
the branch base and first parent. Planning, prewarm and deployment verify that identity
from the detached checkout. A project with a copied workflow needs the updated template
to dispatch a workspace snapshot.

The run resolves its plan before gating: `deploy.ts plan [--force-full | --component <id>]
[--out <file>]` derives the same plan a deploy with that intent would execute, the gate step
runs exactly the planned gates, and the deploy re-derives the plan from the same intent inside
the same concurrency group — a selective release gates selectively in CI too. The operator's
`--force-full`/`--component` travels to the run as the `planIntent` dispatch input, allowlisted
by the workflow before substitution.

### Transport gate evidence

Gates execute once per release, on a bench whose coldness is a property rather than a claim. The
candidate and the hosted runner of the very run driving the release qualify. A gate explicitly
declared with `execution: 'source'` also qualifies for the direct operator bench: DevKit checks out
the exact SHA in a fresh isolated clone, performs the frozen install and executes only that source
gate wave. An omitted declaration means `target`; source gates cannot declare database reads.
The workflow records its gate run with `runner.ts gate --evidence-out gate-evidence.json`; the
file can only be produced where the GitHub Actions environment exists, names the SHA of the
checkout the gates actually ran in, and travels inside the checksummed artifact. The engine
accepts it only when the SHA matches the release, the provenance run id equals the transport run
id of the launcher invocation, and the executed gates cover the plan (the `project-gate` sentinel
names the full monolithic gate and covers any plan). Present-but-wrong evidence is an error, not
a silent fallback.

In Actions, candidate source preparation (`sync`, frozen install, generation) runs on production
in parallel with gates on the hosted exact-SHA checkout. In direct mode the same prewarm overlaps
the isolated operator source wave. Direct evidence binds the source tree, exact gate definitions,
tool identity, runner digest and invocation id; target validation fails closed on any mismatch.
The target still runs every target gate, build, migration, preflight, activation and probe. The
receipt records source and target gate sets separately, so reused proof cannot look like a complete
target verdict. Local mode executes its planned gates on the candidate.

What a gate can read of an environment depends on the bench it runs on:

| Bench | Environment file in the tree | Process environment |
|---|---|---|
| Hosted runner of the transport run | none: the checkout holds what git holds | what the workflow sets |
| Direct operator bench (`execution: 'source'`) | none: a fresh exact-SHA clone | the release binding and the operator's own |
| Candidate, gates that read the artifact | none: the environment link is taken out of the tree while they run | the release binding and the node's own |
| Candidate, gates declared `reads: ['database']` | the link to the deployment's `environmentFile` | the release binding and the node's own |

The candidate's `environmentLink` names the file its deployment serves with, and it is there for
the builds of a build-in-place project and for its processes. A gate that judges the artifact runs
without it: a test runner or a configuration module beside a `.env` loads it unasked, and a test
that writes to its database would write to the deployment's. The link is back before the builds
whatever the gates answered. A gate whose verdict needs the deployment's own data says so with
`reads: ['database']` and runs after the database stages, beside the link. A gate that writes a
file at the link's path stops the release (`A gate wrote the candidate environment link`).

By default the candidate builds before the database migrates, proving it buildable before any
production mutation. A project whose builds read the database — a prerendering frontend cannot
compile against a column that does not exist yet — declares
`database.ordering: 'migrate-before-build'`; `auto`/`bootstrap` then run
`gates → migrate (→ seed) → build`, migration safety (unsafe-SQL scan plus checksum-bound
maintenance verdicts) runs on the exact-SHA worktree before the migrate command, and the receipt
records the ordering plus the structured basis for each admitted migration. A build failing after
migration activates nothing; the rehearse/deploy split refuses the ordering it cannot honour.

Compatibility-aware consumers add `compatibilityVerdicts` to
`createCommandMigrationAdapter` (or `createPrismaMigrationAdapter` from `stitchdevkit/release/adapters`,
which wraps Prisma `migrate status` via `bun x --no-install`, derives `migrationsRoot` from `schema`,
parses only the unapplied block, applies `DEFAULT_PRISMA_UNSAFE_SQL_PATTERN`, and remaps `databaseUrlEnv`
fail-closed). Presence of that array enables strict mode: every pending
migration needs exact bytes, reason and `online-compatible` or `maintenance-required`;
pattern-clean SQL is not accepted as implicit compatibility. Existing `maintenanceVerdicts`
remain source-compatible and normalize to `maintenance-required` only in strict mode.

A project that can execute maintenance transitions adds `database.maintenance` with an id, the
complete DB-dependent process inventory and idempotent `inspect`, `enter`, `quiesce`, `backup`,
`verifyBackup`, `recoverBeforeMutation` and `exit` operations. DevKit seals the effective
transition in candidate evidence, verifies every boundary, forces maintenance activation to the
honest disruptive policy and never exits after an unknown migration/activation outcome. The
attempt, lifecycle receipt and `ReleaseCommandResult.database` expose transition, backup,
operations, interruption and recovery. Consumers omitting both declarations retain the legacy
lifecycle and historical evidence remains readable.

Linux PM2 maintenance carries an authenticated live-to-stopped proof into activation,
including the exact predecessor policy and raw exit code. Completed SQL can be
recovered before candidate activation with separate failed/serving identities.
See [database maintenance and recovery](./DATABASE_MAINTENANCE.md) for the consumer
contract, operator commands and refusal boundaries.

An optional prepare cache is keyed by runtime, runner, commands, restored output paths and declared input bytes. The
consumer declares `minimumColdPreparationDurationMs` (default `5000`); faster cold preparation
skips publication entirely. Eligible entries publish atomically, restore only after
output-integrity verification and disable themselves when measured restore cost is not lower than
the actual install/generate duration. Disabled entries are rejected before expensive hashing.

Component gates and builds declare typed `dependsOn`. Independent ready commands execute in
parallel waves; probes use the same deterministic same-phase DAG. Unknown dependencies and cycles
fail before any production mutation. Runtime-only
framework state such as Next Image cache is declared with `runtimeStatePaths`, relocated outside
the sealed release, and linked back by SHA-scoped symlinks. Reused outputs preserve those symlinks
verbatim; only selected outputs receive fresh candidate-SHA runtime state.

Internal engine commands remain implementation/test primitives. They are not public operator
choreography and require no candidate digest or run-ID handoff.

`createChromiumPageProbe` defaults to `resourcePolicy: 'document-only'`: Chromium still launches,
navigates the real document, checks its HTTP response and preserves timeout classification, while
image, media and font requests are aborted before navigation can start an unbounded cold-resource
burst. A consumer that intentionally verifies the complete resource graph declares
`resourcePolicy: 'full-page'`. Scripts and styles remain enabled in both modes so a DOM smoke does
not become a static-HTML check.

The browser this probe launches lives outside the release root, in the host's Playwright cache, and
its revision is decided by the `playwright` package the candidate installs. The release brings it
onto the host itself: once the candidate's dependencies are installed it launches the browser, and
when that fails it runs the candidate's own Playwright installer (`install chromium --only-shell`,
Playwright 1.49 or newer) and launches again. A browser that launches is left alone, so a release
on a host that holds it runs no installer and downloads nothing; one whose cache was emptied gets
the browser back from the next release, whether its candidate is prepared now, restored from the
prepare cache or retained. A revision the cache marks installed while its executable is missing is
installed again; a launch that fails for another reason is not answered with a second download.
The installer's removal of browsers it calls unused is switched off for that command: it keeps
only the revisions of installations that ran it and still exist, and a release whose browser was
already on the host never ran it, so the release that serves and the ones a rollback returns to
can be strangers to it. Their revisions stay. Nothing removes an old
revision from the cache (about 280 MB each, unpacked); that is the host owner's to reclaim, and the
revisions still needed are the ones the Playwright of the serving release and of each retained
release names. A `rollback` prepares what the retained release needs once that release serves, so
a removed revision comes back where the host can fetch it, and a failed preparation never holds
the rollback. A host that cannot reach the download
or cannot run the browser refuses the release with what the installer or the launch said, before
anything is activated; the shared libraries Chromium needs stay a host matter
(`playwright install-deps chromium`). The browser cache, a proxy and the download host are read
from the environment of the release process (`PLAYWRIGHT_BROWSERS_PATH`, `HTTPS_PROXY`,
`PLAYWRIGHT_DOWNLOAD_HOST`), for the launch and the installer alike, never from the project's
environment file: the browser serves the probe, not the application.

Any host requirement may do the same with `prepare(context)` beside its `check(context)`: it
brings what the check asks for when the host does not hold it, is safe to repeat, bounded in time,
and returns only once the capability is there. A release runs it before the check, before the
project's `preflight` command and before any stage that changes the database: in the `preflight`
stage, and for a release that changes the database or the content before its build
(`ordering: 'migrate-before-build'`, content actions) also in `prepare`, with the sources, because
that route's preflight comes after the migration. A required
preparation that fails stops the release as `Required host capability could not be prepared: <id>`;
an optional one says why and is left to its check. Verifying the release that already serves runs
the check alone and installs nothing.

## Managed application runtime

A managed StitchKit application has one preferred consumer declaration:

```ts
import {
  adoptManagedApplicationRelease,
  defineManagedApplicationRelease,
  runManagedApplicationFirstHostCommand,
} from 'stitchdevkit/release';

export const release = defineManagedApplicationRelease({
  application: {
    schema: 'managed-application-release/v1',
    id: 'example-worker',
    packageRoot: '.',
    entrypoint: 'dist/index.js',
    inputs: ['src/**', 'package.json', 'bun.lock'],
    databaseInputs: [],
    outputs: ['dist'],
    scripts: { check: 'check', test: 'test', lifecycle: 'test:lifecycle', build: 'build' },
    runtime: {
      mode: 'systemd',
      runtimeRoot: '/srv/example-worker',
      environmentFile: '/etc/example-worker/env',
      unit: 'example-worker.service',
      launcher: '/usr/bin/bun',
      args: [],
      user: 'example-worker',
      group: 'example-worker',
      policy,
      probe: systemdReadinessProbe,
    },
    resourceBudget: { memoryMb: 256, cpuPercent: 50 },
    stateRootEnvironment: ['RUNTIME_DATA_ROOT'],
    stateExporter: 'stitchkit-application-snapshot/v1',
    shutdown: { gracePeriodMs: 10_000, forceTimeoutMs: 5_000 },
    routes: [],
  },
  project,
  observation: { deploymentId: 'primary', environment: 'production' },
  // Optional: terminal release facts for an application that subscribes to them.
  releaseTransition: {
    stateDirectory: 'runtime/release-transitions',
    publicSummary: 'commit-subject',
  },
  readiness,
});
```

The builder derives the release project, component graph, process, target, readiness binding,
observation identity and passport. A database-enabled project must additionally declare its
consumer-owned migration inputs. The lower-level project and adapter APIs remain available for
advanced projects. `pm2` is transitional; `systemd` is canonical production
authority. A prepared runtime manifest carries the resulting
`managed-application-runtime-passport/v1` with its exact release SHA and declaration digest. PM2 compatibility is
transitional only: discovery remains read-only and never becomes production desired state.

`releaseTransition` is opt-in and is forwarded by the standard runner. An application reads the
transition files with its own inbox. `stitchdevkit/release-transition` turns a transition
into a card of plain localized lines (`describeReleaseTransition`) with formatters for Telegram
HTML and plain text, and keeps the release incident and
the card of every transition across restarts (`createReleaseCardJournal`). It imports only Zod:
no release engine, no application framework, no channel. The
[release card](../../../docs/architecture/release-cards.md) document describes the card, the
journal, and the delivery an application owns.

A managed application keeps the declaration above in `scripts/release/declaration.ts` and one
runner, `scripts/release/runner.ts`, that hands it to `runReleaseProjectCommand`; the runner serves
`explain`, `check`, `bundle`, `adopt`, `first-host` and `deploy`. The layout, what must exist
before the first command and every command in order — through deploy, verify, rollback and status —
are [the managed deployment recipe](../../../docs/architecture/managed-deployment.md#the-recipe-through-the-ordinary-api),
which a test runs as written. The first-host result is read-only and
reports all missing or conflicting environment, origin, runtime/state, executable and supervisor
facts before transport. `runner.ts --help` lists the commands, one line each (exit 0); a bare
`runner.ts`, an unknown command or an argument a command does not take is answered with one line of
reason and the usage of that command, without a stack (exit 2). `deploy` releases the committed HEAD
and takes no SHA: a positional one is refused by saying so, and a retained release is returned with
`deploy --rollback <sha>`. A clean release uses the committed revision; an explicit dirty snapshot is
still a distinct operator choice. Status, bounded logs, restart and rollback remain existing DevKit
operator actions and always bind to the active catalog/release evidence.

StitchKit owns process-local lifecycle and its `ApplicationSnapshot`; DevKit owns immutable release,
placement, persisted observation and rollback; the application owns domain behavior, database
semantics and product metrics. Durable data stays below the declared runtime/state roots, outside
sealed releases. PubSub may wake a live view, but it is never canonical state and cannot replace the
persisted snapshot or release receipt.

Adoption is a check and non-deploying: `runner.ts adopt` verifies the Bun lock and the declared package
scripts of the declaration in `project-config.ts` and writes no file; the declaration is not kept in the
checkout, the engine derives it and its digest at release. Optional StitchKit application
state is read only from `state/operations/managed-application-runtime-state.json`, bounded to 64 KiB
and identity-bound. A service declaring `stitchkit-application-snapshot/v1` uses the lightweight
runtime adapter without constructing a passport or path:

```ts
import { createApplicationStatePublisher } from 'stitchdevkit/runtime';

const publisher = createApplicationStatePublisher({ application });
await publisher.start();
await publisher.close();
```

Activation injects the fixed `DEVKIT_RELEASE_IDENTITY_FILE` together with release SHA/root and state
root. `DEVKIT_RELEASE_STATE_ROOT` names the runtime `state` directory itself for the processes a release
starts; the gates it runs on a candidate get `<runtime>/candidate-state/<sha>` under the same name, and an
application reads either through `applicationStateRoot()` from `stitchdevkit/runtime`. The publisher appends
only the fixed `operations/managed-application-runtime-state.json` suffix, so it converges on the same
`state/operations/...` file read by the operator surface. The publisher validates that immutable
passport and subscribes to the structural v1 source (`id`, `getSnapshot`, `subscribe`),
without requiring an application StitchKit dependency or a shared framework version. The packed
helper carries no operational release engine or native loader. One sink coalesces revisions,
publishes heartbeat with an independent publication sequence and flushes the final snapshot within
the passport's shutdown budget. Close status distinguishes the last delivered publication from
the last delivered application revision; diagnostic callbacks cannot interrupt shutdown.
Each neutral envelope repeats the exact release
SHA and declaration digest; `stitchkit-managed-server/v1` remains readable for HTTP services. `apps`
reports missing, invalid, oversized or mismatched state as `unknown` alongside—never instead of—the
independent runtime and incident fields.

Engine-owned host-tool discovery is independent of the launcher's ambient `PATH`. Those tools
resolve only through the running Bun directory and supported Linux/macOS system directories, and
their call sites cannot inject another executable directory through `env.PATH`. Consumer-declared
commands retain their existing environment and executable discovery. An engine tool that is
genuinely absent fails as `CommandStartError` (from `stitchdevkit`) with its command name.

The production engine resolves `plannedStages` once before the first stage starts. The initial
`running` attempt and lifecycle event therefore expose the complete ordered route immediately;
later attempts, the verified receipt/event and `ReleaseCommandResult` preserve that same list.
Completed route timings must remain its prefix, with cleanup allowed to terminalize a failed route
early; successful evidence must match the plan exactly. Historical evidence reports
`plannedStages: null` instead of inventing a route.

The terminal result accounts for local orchestration, every lifecycle stage, activation and
verification operations, parallel spans and explicit measured gaps. Every run also writes an
append-only attempt; successful cleanup is requested durably and executed later under the same
production lock.

## Release launcher

`release-launcher.sh` ships inside every release artifact and is public surface: on a host that
has no installed runner and no built project yet, a consumer calls it directly to bootstrap the
first release. Everything below is contract — a change here is an API change and appears in the
CHANGELOG.

**It runs only from a verified artifact directory.** The launcher refuses to execute from
anywhere else, because the directory it sits in is what it is about to trust:

```text
✅ /tmp/release-*                          # ephemeral, removed after the run
✅ /tmp/stitchdevkit-release-*                    # ephemeral, removed after the run
✅ */state/runtime/runners/<sha>           # persistent, directory name must equal release-sha
❌ any other path                          # Invalid release artifact directory
```

Bootstrap therefore unpacks the artifact into `/tmp/release-<something>` or
`/tmp/stitchdevkit-release-<something>`. A checkout placed under a project-named directory is rejected,
and the restriction is deliberate: the allowed set is narrow so an unverified copy cannot be
launched by accident. The project's own artifact directory is not on the list either — every
transport stages into an ephemeral root, so the directory the launcher trusts is always one it may
also destroy.

The launcher creates the directory of its own lock file before taking the lock. Nothing else on
the host is provisioned: the engine owns the rest of the runtime tree, and the first release on an
otherwise empty host must not fail on a missing lock directory.

`buildReleaseArtifact` produces the runner half only — runner, launcher, `release-sha`, checksums.
`release-plan.json` and `source.bundle` belong to one particular release and are written by the
transport, so "build the artifact, then start the launcher by hand" is not a path: the launcher
would have no plan. Consumers call it from their own `bundle.ts` to prove the runner builds.

**Arguments.** The launcher accepts only the listed flags, and every file path is validated against the artifact it
lives in:

| argument | meaning |
|---|---|
| `--detach` | direct transport asks production to own an `auto` invocation in a transient unit |
| `--sha` | 40-hex release SHA; must equal the artifact's `release-sha` |
| `--source-bundle` | must be `<artifact>/source.bundle` |
| `--plan-file` | must be `<artifact>/release-plan.json` |
| `--gate-evidence-file` | must be `<artifact>/gate-evidence.json`; optional |
| `--transport-run-id` | opaque id recorded in the attempt; bound against gate evidence |
| `--invocation-id` | operator-owned UUID carried into control, attempt, receipt and result |
| `--snapshot-base` | optional exact parent SHA for a dirty snapshot |
| `--snapshot-parent` | optional trusted first parent paired with snapshot base |
| `--lineage-anchor` | optional trusted history equivalent of the active runtime SHA |
| `--mode` | internal transport mode: `auto` (default) or source-only `prewarm` |

The transport may request only `auto` or `prewarm`; lifecycle choreography remains closed. There
is no `--command`, and no `bootstrap` mode to request: bootstrapping is what running `auto` on a
host without a current release already does. `prewarm` cannot activate and does not publish a
persistent runner.

For a direct `auto` release, the initial SSH call ends once production accepts the validated
`invocationId` into its own transient unit. The operator prints that identity immediately, reads
the lifecycle only through its atomic invocation pointer and exact attempt archive, then waits for
the engine-selected staging root to disappear before returning the result.
Closing the operator terminal or losing SSH after acceptance stops observation, not the release.
The production launcher keeps ownership of the verified staging root and removes it on exit; a
client cleans staging only when acceptance never happened. No latest-attempt lookup, arbitrary
path, remote shell payload or inherited caller `PATH` participates in this handoff.

### GitHub mirror and rollback

A project may declare its GitHub reflection:

```ts
mirror: {
  repository: 'owner/name',
  workflow: 'release-watch.yml',
  environment: 'production',
  protocol: 'v2'
}
```

Every direct deploy then dispatches the watcher workflow fire-and-forget and keeps a
Deployments timeline. Protocol v2 creates one operator-owned `invocationId` before dispatch and
threads it separately from the production-owned `attemptId` through launcher, active control,
attempt, receipt and result. Watcher concurrency, attempt selection and run URL correlation use
that UUID, never SHA or a timestamp window. `invocationId` is observational only and is absent
from every plan, migration, activation and rollback decision. The mirror reports evidence; it never
produces it: every call is bounded by a short timeout outside the measured release path, a dark
mirror becomes `mirror` data in the result (and a warning in the terminal), and the release
neither waits for nor changes outcome because of it. The watcher canon ships as
`templates/consumer/release-watch.yml` — a witness with `contents: none`, identity-only inputs
and ssh+jq for tools; it tails the exact invocation's append-only stage log
(`attempts/<sha>-<attemptId>.log.jsonl`, entries born redacted) and renders one of four honest
outcomes: production succeeded/failed from the correlated attempt, launcher not invoked
after an evidence-backed 15-second grace, or observation failed. The last says nothing about
production. The engine maintains a bounded, atomic observational index at
`runtime/invocations/<invocationId>.json`, so one watcher poll reads one pointer and the exact
attempt instead of scanning retained history. Pointer-write failure is fail-open and can only
degrade the witness to observation failed. Watcher SSH calls share a short-lived multiplexed
connection. An SSH error during the launcher call is ambiguous and never fabricates a failure.
Protocol v1 is a temporary opt-in default for consumers that have not installed the v2 workflow;
set `protocol: 'v2'` only in the same change that adopts the canonical template.
`deploy mirror-sync` repairs the projection from append-only attempts and durable local intents,
including rollback and terminal failures, without changing production truth. It reads the host's
attempt history in bounded parts — a listing of names and sizes, then groups of whole files of at
most half a read's output — so a history of any length is reconciled; a file that is not an attempt,
or alone larger than half a read, is named in the outcome's `skipped` and the rest is mirrored.
Every page of the environment's deployments is read, so an attempt already mirrored is never
created again.

Lifecycle events for completed production stages may carry an additive
`payload.logArtifact`. An available reference is exact-invocation/attempt/SHA/stage/ordinal and
digest bound; `capture-failed` is observational and never changes the release outcome. Read it
through the owner runner only:

```bash
bun scripts/release/runner.ts release-log-read \
  --cursor v1-00000000000000000042 \
  --digest <sha256-from-logArtifact> \
  --attempt <attemptId> \
  --after v1-00000000000000000100 \
  --max-bytes 32768 \
  --max-lines 100
```

The command accepts no path, runtime root or shell command. It returns typed bounded slices and
explicit expiry/corruption/mismatch/oversize outcomes. Stage artifacts are born redacted, capped
at 512 KiB, paged at no more than 64 KiB/200 lines per call and retained with attempt logs for 30
days. Receipt `logArtifacts` is additive; historical attempt, receipt and lifecycle readers default
it to empty/null.

Success is one strict, versioned shape:

```json
{
  "status": "ok",
  "schemaVersion": 1,
  "artifactType": "release-log",
  "artifactId": "release-log-<sha256>",
  "sha256": "<artifact digest>",
  "lifecycleCursor": "v1-00000000000000000042",
  "invocationId": "<uuid>",
  "attemptId": "<uuid>",
  "sha": "<git sha>",
  "stage": "build",
  "transitionOrdinal": 4,
  "byteOffset": 1024,
  "byteLength": 8192,
  "lineCount": 20,
  "sourceBytes": 8192,
  "truncated": false,
  "capturedAt": "2026-08-22T00:00:00.000Z",
  "retentionDays": 30,
  "entries": [],
  "returnedBytes": 0,
  "nextCursor": null
}
```

Every listed field is required and unknown fields are rejected by the exported
`ReleaseLogArtifactSliceSchema`. Non-success results remain the discriminated typed outcomes in
`ReleaseLogArtifactReadResultSchema`.

`bun run deploy --rollback <sha>` runs the retained checksummed runner under
`state/runtime/runners/<sha>` to re-activate the requested release. The same deployment lock also
covers the current operator's checks of the serving SHA and current probes. The terminal result,
progress and release journal follow that current verification. A failed or cancelled check keeps
the retained activation attempt and closes the operator attempt as failed.

The MCP probe remains on `stitchdevkit/release/probes/mcp`; its SDK is an ordinary bundled dependency.
It accepts the same probe contract as the barrel factories, `dependsOn` included. Every public
factory rejects an unknown input key rather than dropping it, so a misspelled or unsupported field
fails at declaration instead of quietly removing a dependency edge from the verification DAG.
Distribution happens through the single StitchDevKit package and its verified suite manifest.


Explicit partial publication uses repeated `--component` options and the SDK's
`components` / `requestedComponents` arrays. It separates checked components from
published applications and refuses incompatible retained dependencies before naming a
release. See [selective publication](../../../docs/architecture/selective-publication.md).

`apps occupant-transition --request /absolute/request.json` retires a measured stopped
external occupant or transfers it atomically to a declared deployment. The request binds
its UUID to the complete expected occupant snapshot. It does not stop a listener, accept
stale ownership or retire a permanent occupant. Transfer preserves its assigned port even
when the following adoption fails.

Node-owned routing is accepted per deployment and exact domain set through the node profile's
`routes.domainPolicies`. Roles on one domain form one service server; HTTP redirection, ACME
placement, TLS/includes, body limits and per-role proxy policies belong to the node's accepted
policy. Domains outside that set stay unmanaged. Enabling an include root is not acceptance of
every handwritten vhost. A consumer still declares its own routes and external TLS paths.

The public `stitchdevkit/release/node-control` surface exports route declaration, rendering,
apply/restore and `withNodeRouteReloadLock(stateRoot, action)`. Application-owned upstream
handoffs take that same node lock around their own config test and reload. The API serializes
reloads; it does not take ownership of a consumer's candidate handoff.

First cutover supplies an explicit `predecessor: {file, sha256, scope: 'domain-servers'}` to
`applyDeploymentRoute`. The checked physical file is rewritten only for the accepted domains,
preserving other server names and foreign bytes. Persist the `beforeInstall` checkpoint before
the first mutation. Restore refuses newer fragments or changed retired bytes, including after
a restart. Without an explicit predecessor, a foreign server with the same name is a conflict.
Static upstream aliases must resolve to one live peer at the issued endpoint. Expanded includes
cannot add undeclared listeners, TLS paths or other proxy endpoints. A failed read/test after
writing restores the files before a reload; serving observation uses the same endpoint rules.

`runNodeWorkload` normalizes the disposable child and guard's OOM score to the node profile's
`oomScoreAdjust` (default `0`, range `0..1000`) before a scope or payload starts. A protected
supervisor keeps its own score. An unavailable normalization refuses admission; it never lowers
the node's memory budget or lets a protected control-plane score reach an unbounded child.

Changelog content is independent of publication authority:

```ts
import {
  ChangelogReadError,
  ChangelogSectionSchema,
  readChangelogSections,
} from 'stitchdevkit/release/artifacts/browser';

const sections = readChangelogSections(exactSourceMarkdown);
const history = ChangelogSectionSchema.array().parse(sections);
```

The caller obtains Markdown at the exact source revision; the reader reads no checkout, executes
no source and has no HEAD fallback. It supports plain/bracketed version headings, ISO dates,
Unreleased, CRLF and fenced examples. A `release-tasks` block is excluded from notes. Missing
metadata remains absent; `created: null` is unknown and `created: []` is an explicit empty list.
Delivered and created refs may overlap. Count completed work from `delivered.inclusion`, not by
adding both lists. Duplicate versions, blocks, mapping keys and list refs, invalid values and
unclosed fences throw `ChangelogReadError` with structured `issues` (reason, version, line,
column, field). The `stitchdevkit/release/artifacts/browser` subpath is browser-safe and imports no Node or runtime modules (the same symbols are also re-exported from `stitchdevkit/release/artifacts`). For browser-safe release observation, publication, target, receipt and live-log schemas together with pure synchronous `verifyNodeSourceEvidence` and `verifyReleaseReceiptEvidence`, import from `stitchdevkit/release/contracts`.
These are historical source notes, not delivered receipts or changes measured over an epoch.

### Probe request headers

`createHttpProbe`, `createJsonProbe`, `createSocketIoProbe` (from
`stitchdevkit/release`) and `createMcpToolProbe` (from
`stitchdevkit/release/probes/mcp`) accept optional
`requestHeaders: Record<string, string>`. These are outbound headers;
`createHttpProbe.expectedHeaders` still asserts the response.

```ts
createJsonProbe({
  id: 'local-readiness', phase: 'post-activation',
  url: 'http://api.example.invalid/internal/readiness', expectedStatus: 200,
  requestHeaders: { 'X-Forwarded-Proto': 'http' },
  equals: { status: 'ready' }, releasePath: 'release',
});
```

Omitting the field supplies no custom headers. Values must be strings containing
HTTP field bytes; control characters other than horizontal tab and non-byte
characters are refused at construction. Leading/trailing spaces and tabs are
trimmed consistently with HTTP. Names must be HTTP tokens; case-insensitive
duplicates are refused instead of being joined. Header values are treated as
confidential and redacted from reflected diagnostic messages and causes.

For MCP, any spelling of `Authorization` in `requestHeaders` is a configuration
error: `tokenEnv` owns the probe's bearer token. The shared `callMcpTool` adapter
accepts the same field and reserves Authorization for its `token` argument.
Headers accompany initialization, session and tool requests through the ordinary
Streamable HTTP client; that client still owns protocol/session headers.

The Socket.IO probe uses Bun's native WebSocket headers option. A caller can
declare `Host`, `Origin` and `X-Forwarded-Proto` for a loopback handshake; the
server remains responsible for checking the actual peer and trusted ingress.
DevKit does not infer a protocol or weaken that policy. Native handshake fields
remain under the transport's control. Status, body and release assertions,
retry policies and request deadlines are unchanged. Verifier-command cancellation
continues through the bounded command runner; this field adds no cancellation API.

### A probe of your own

A probe is an object with `id`, `phase`, an optional `retry` and `verify`. When no factory
expresses the check — several fields of one answer judged against each other — write `verify`
yourself and tell the engine what kind of failure it met. The engine reads the kind from the class
of the thrown value, so throw through the package's own exports:

```ts
import {
  type ReleaseProbe,
  readProbeJson,
  semanticProbeFailure,
} from 'stitchdevkit/release';

export const receivers: ReleaseProbe = {
  id: 'receivers',
  phase: 'post-activation',
  retry: { maxAttempts: 5, backoffMs: [500, 1_000, 2_000, 5_000], budgetMs: 25_000 },
  async verify() {
    const { json, responseStatus } = await readProbeJson({
      id: 'receivers',
      url: 'http://api.example.invalid/internal/readiness',
      expectedStatus: 200,
      temporaryStatuses: [503],
    });
    const { total, started, failed } = ReceiversSchema.parse(json);
    if (started + failed !== total) {
      throw semanticProbeFailure({ message: 'receiver counts disagree', responseStatus });
    }
    return { responseStatus };
  },
};
```

| What happened | Throw | The engine |
|---|---|---|
| The request did not complete, or its body was cut short | `transientTransportFailure({ message, cause })` | retries within `retry` |
| The service said it is not ready yet | `transientReadinessFailure({ message, responseStatus, retryAfterMs })` | retries within `retry`; `retryAfterMs` can lengthen the scheduled delay |
| The service answered and the answer is wrong | `semanticProbeFailure({ message, responseStatus })` | ends the probe |
| Anything else thrown | — | records `runtime` and ends the probe |

`readProbeJson` makes one request per engine attempt and throws the first three itself: a
status listed in `temporaryStatuses` carries the response's `Retry-After`, and any other
unexpected status, a body that is not JSON by its content type and JSON that does not parse are
semantic. It accepts `requestHeaders` and keeps their values out of every failure. Every attempt
is written to the receipt with its kind and response status.

`ReleaseProbeFailure` is exported for reading a failure (`kind`, `responseStatus`,
`retryAfterMs`) and for `instanceof` in your own tests. A class that only shares its name and
fields is `runtime` to the engine: import the package by its name, never a file inside it.

### Published task results

The optional task-result API in `stitchdevkit/release/artifacts` freezes accepted identities and
shipping member digests against the actual native package before publication. HTTP
registry observations and signed filesystem origins share the same proof and
browser-safe resolver. `verifyPublishedOriginTaskResults` independently reads the
version-pinned origin through its trust key, verifies the suite and package object,
and returns a versioned content-addressed origin receipt. Staging, a closed task
or a newer version cannot satisfy a task-result requirement.

The canonical suite producer seals the complete accepted set in its existing
transaction state and writes per-package proofs into the existing publication
journal. Resume refuses moved task or package identities, invalid records and
missing retained build evidence before publishing. Private acceptance notes and
result mappings never enter shipped package bytes. See the
[task-result contract](../../../docs/architecture/task-result-publication.md).

### Node dev stands

A development node can park, wake, pin and automatically sweep idle development stands through a
sibling policy file `dev-stands.json` beside `apps-profile.json`, without widening the strict profile
schema. `node-dev-stand` exposes `list`, `park`, `wake`, `pin`, `unpin` and `sweep` (also wired into
Linux `stitchdevkit-apps-update.service` `ExecStartPost`). Read-only status is served through the
resident read socket (`node-dev-stands-read`), and remote holds go through the runtime-owner service
under the dedicated `dev-stand-pin` scope (`dev-stand-pin` / `dev-stand-unpin`). See
[dev-stands architecture](../../../docs/architecture/dev-stands.md).
