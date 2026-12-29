---
title: Release adoption
description: Consumer cutover to the one-command DevKit release contract and immutable production layout.
type: architecture
status: active
created: 2026-08-09
updated: 2026-12-29 01:51 +04:00
---

# Release adoption

## Consumer boundary

The project keeps one root `devkit.config.ts` (`defineApp` from `stitchdevkit/app`) and runs
`devkit release` (or, for lower-level custom declarations, keeps `scripts/release/project-config.ts`
with `devkit release` or a thin runner calling `runReleaseProjectCommand`), plus its lockfile
boundary and official workflow template. DevKit owns every generic release operation. Consumer
wrappers, copied engine modules, alternate deploy paths and compatibility aliases are forbidden.

The project's release runner calls `runReleaseProjectCommand({ declaration, projectRoot, args: Bun.argv.slice(2) })`
from `stitchdevkit/release` (or the project keeps no runner file and invokes `devkit release`), and a
consumer that needs a durable terminal notification exports `deployObserver: { terminal }` from its
declaration module beside `afterVerifiedDeploy`; the exact calls are in
[the release README](../../packages/sdk/release/README.md), the one place they are written.

The callback runs once for success, no-op, rollback or failure and receives the same typed result
returned by the command, including `invocationId` and verified `processActivation` when activation
occurred. Callback failure is fail-open for the authoritative release verdict and is recorded in
the result as `observers.hook: { status: 'failed', detail }`, not only printed.

### The transition an application reads

A direct release also hands over its **transition** — what it did, as data an application can
retell in its own voice. The type is `ReleaseTransitionSchema` from
`stitchdevkit/release-transition`. This pure subpath imports only the tool's own Zod,
so a running application imports it without loading the release engine, `stitchkit` or
`socket.io`. The package supplies its own dependency graph; the application's dependencies
are independent:

- `outcome` — `verified`, `failed`, `rejected` or `no-op`;
- `impact` — `new-version-serving`, `new-version-serving-unverified` (activated, then its
  verification failed), `previous-version-serving` or `nothing-changed`;
- `product.before` / `product.after` — versions from the product's release registry on the node, not from
  `git show`;
- `components[]` — per component of the declared component graph: `switched`, and `before` /
  `after` SHA and version. A component this release did not switch has the same version on both
  sides and says so;
- `stages` — `activated`, then `verified`, `failed` or `rolled-back`;
- `summary` — explicitly public source metadata: `available` with `text` and
  `source: { kind: 'commit-subject', sha }`, intentional `none`, or `unavailable`
  with `not-declared`, `source-unavailable`, `invalid-source` or `synthetic-source`.

Two ways to receive it, one, both or neither:

```ts
// in the project's declaration module beside afterVerifiedDeploy: the second argument is the transition
export const deployObserver = {
  async terminal(result, transition) { /* IndexNow, own webhook, own channel */ },
};

// on the node, for the running application: declared delivery
defineReleaseDeployConfig({ ..., releaseTransition: {
  stateDirectory: 'runtime/release-transitions',
  publicSummary: 'commit-subject',
} });
```

Declared delivery writes `<state>/<stateDirectory>/<invocationId>.json` atomically: the same
transition written again is `replayed`, a different one under the same name is refused, and an
SSH failure is retried. Its outcome is `observers.transition` in the result, and a delivery that
failed is named in the release's own result — on a successful release and on a failed one — so a
transition that never reached the application is visible to the operator, not only in the result
JSON. `not-declared` stays silent: a project without a declared transition has nothing to deliver.

The versions behind `product.before` / `product.after` come from the product's release registry on
the node (`product/product-release-registry.ts`), read as data: the node returns the `sha → version` projection, so the read's size is a function of
the publication count, not of the registry file (which is dominated by artifact payloads). The
read carries the repository-content budget, never the stage diagnostic budget, so a registry that
grew past `STAGE_OUTPUT_MAX_BYTES` cannot cancel the delivery. An absent registry yields an empty
version map; an unreadable one fails the transition visibly.
Every declared `releaseTransition` requires a relative `stateDirectory`, including JavaScript
configuration. An incomplete declaration is refused instead of discarding the public choice.

`publicSummary: 'commit-subject'` marks the exact release commit's subject as public. The producer
reads `result.sha` in the source checkout and delivers its subject unchanged, as one nonblank line
of at most 512 characters without control characters. The body, HEAD and internal intent are
never fallbacks. A rollback's summary describes its target commit; the `command` and `outcome`
identify the rollback itself. The application formats and escapes plain text for its channel.
`publicSummary: 'none'` deliberately omits the text; an omitted declaration yields
`unavailable/not-declared`, even when a Git repository exists. An unreadable or invalid source
leaves the transition deliverable with a closed reason code, never a private path or raw error.
The full query failure remains in the producer's internal stderr diagnostics, separate from
the transition and the terminal hook's public summary.
DevKit knows no channel: the project chooses where a release is told, and owns the delivery.
The [release card](release-cards.md) retells these facts as plain localized lines any channel
can format, and its journal keeps the release incident across restarts; a project takes both,
either, or only the transition.

Internal dirty snapshots have no client summary: `unavailable/synthetic-source`.
On a rollback to a snapshot the saved origin ref is checked, even if the local ref is absent.
This is a network request of the terminal phase; every summary request is bounded by 5 seconds. An unavailable or
hanging origin gives `unavailable/source-unavailable` without delaying the outcome without bound.
Unavailable provenance and a failed source not matched to the invocation remain unavailable;
HEAD does not replace the sources of the failed attempt. Replace refs take no part in reading the subject; the object
must be an exact commit.


`lifecycleNotifier` in the engine options is internal: the node runner's binding to the node
event bus, not a hook for projects. Projects use the two ways above.

### Finishing a release whose verification failed after activation

A run can switch `current` and then fail a post-activation check the operator fixes afterwards.
The release serves, and the registry still names the previous one, so every reader calls the
node degraded. Repeating the deploy cannot finish it — it now plans against the release that
serves, and is refused with `Release <sha> is already serving … Finish it with deploy verify`.

```bash
bun run deploy verify
```

proves the serving release under the production lock and records it as serving. The other way
out is `bun run deploy --rollback <previous-sha>`.

Up to 0.150.0 a repeated run of such a release overwrote the rollback target in its runtime
manifest with the release itself, and `verify` then refused with `Production runtime manifest
differs from the exact release declaration`. From 0.150.1 binding takes the predecessor from the
release metadata, and `verify` restores a target that differs in nothing else, printing
`✓ restored the rollback identity of <sha> from its release metadata`.

```ts
// runner.ts
import path from 'node:path';
import { runReleaseProjectCommand } from 'stitchdevkit/release';
import * as declaration from './project-config';

await runReleaseProjectCommand({
  declaration,
  projectRoot: path.resolve(import.meta.dir, '../..'),
  args: Bun.argv.slice(2),
});
```

## Product release

```bash
bun run deploy
bun run deploy --component backend
bun run deploy --component frontend
bun run deploy --force-full
bun run deploy --direct
bun run deploy --local
bun run deploy --local --dirty          # snapshot of the dirty working tree
bun run deploy --rollback <sha>
bun run deploy verify                   # finish a release activated by a run that failed after it
bun run deploy gc                       # reclaim what the node holds beyond its retention, now
bun run deploy --repair-history         # realign the mirror after a rewrite
bun run deploy --reanchor-equivalent-history <old-sha>:<replacement-sha>
bun run deploy --content-overwrite <declared-scope>
```

Default planning compares active production SHA with exact HEAD and yields no-op, selective or
full scope. Explicit component intent either produces an honest selective plan or rejects before
dispatch; it never silently expands to full. Documentation-only change returns no-op. A commit whose changed paths are *all*
control-plane or *all* adoption still plans as no runtime impact and is then **escalated to a
full release** by `resolveDeploymentPlan`, on the same rule that already escalated a no-op for a
project with external build inputs or content: nothing to activate is not the same statement as
nothing to check, and such a commit changes the machinery that judges the product.

Suite adoption classifies archives from the exact active and target commits through bounded
Git metadata probes. Each archive must be a regular blob at the canonical literal path, and
its object must be available; directories, symlinks, missing objects and invalid commits refuse
planning. The probe reads no archive payload, so archive size does not consume the text capture
budget. This proves presence and type only: signed suite admission still verifies artifact
identity and bytes independently.

Consumers whose build reads mutable external state declare secret-free build-input fingerprint
providers with exact component/build ownership. Their exact digests become part of plan/candidate
identity and cache keys; changing one prevents same-SHA no-op/reuse. Content capabilities explicitly
name any provider whose desired digest is produced by apply, so planning seals desired source intent
rather than the stale pre-mutation read model. Consumer-owned content synchronization declares inspect, mandatory
backup, apply and post-apply verification plus protected overwrite scopes. DevKit orders it before
build and refuses the split rehearse/deploy path; it never embeds consumer catalog or database
semantics.

Target-binding activation is an explicit project policy (`availability-and-switching-policy.md`).
Omitting the declaration preserves the compatible `disruptive` default: `createSystemdSupervisor`
stops the previous generation's units and starts the candidate units in dependency wave order, emits
a warning before mutation, and records the policy throughout release evidence. Projects whose routed
HTTP roles serve behind the node's built-in Go traffic switch (`devkit-switch`,
[`traffic-switch.md`](./traffic-switch.md)) opt into the stricter contract:

```ts
export const releaseProject = defineReleaseProject({
  // ...
  processActivation: {
    targetBindingStrategy: 'zero-downtime',
  },
});
```

`createSystemdSupervisor` wires every routed role through `devkit-switch` automatically with no
consumer-written handoff callback or router hook: dual-slot roles boot a standby unit on their
node-issued standby port, pass readiness probes, receive traffic with in-flight drain of the
predecessor, switch the canonical unit, and retire the standby unit; single-instance HTTP roles
(`singleInstance: true` or `{ maxPauseMs }`) pause incoming requests at `devkit-switch` while the
unit restarts in place and lift the pause on rollback. For target-binding handoffs,
`processActivation.interruptionMs` is `null` and real user-visible continuity is measured externally
by `availabilityMeasurement` (`httpAvailabilityMeasurement`). `zero-downtime` fails closed before
mutation when the node lacks `devkit-switch`, a route is not routed behind the switch, or
`availabilityMeasurement` is undeclared. Never declare this strategy without `devkit-switch` and
`availabilityMeasurement`; use `disruptive` until routes sit behind the switch.

**One gate list, not two.** The consumer's local `gates` script must be a superset of the
release gates, and the way to guarantee that is to execute the release's own list instead of
maintaining a second one: the engine CLI's `gate` command (the consumer's `scripts/release`
runner entry) runs every gate the component graph declares — the exact set a release executes
on the candidate. A hand-maintained local list drifts silently: if the project-local script omits
one declared release gate, local green and release green become different claims. `bun run gates`
= project-local checks plus the engine gate list; nothing the release runs may be absent locally.
The same holds for what runs before the gates: the `gate` command runs the declared
`commands.generate` (a Prisma client, for one) in the checkout first, as a node does after its
install, so a fresh checkout is judged against the code its schema generates rather than against
none, or against an older generation. Generation writes derived, ignored files; a
tracked file that changes while it runs is refused as `gate-generation-changed-tracked` before any gate
runs. The refusal lists only the lines of `git status` that differ, and says what to do when generation
wrote them and when somebody else edited the tree meanwhile.
Explicit `buildResourceLimits` in such a local CLI run take part in the combined
memory admission across the host and all effective parent cgroups. Ready commands that do not
fit together run in separate groups; budgetless commands run one at a time.
Even if the next command by itself exceeds the current remainder, the group already admitted
finishes first, and the queue measures memory again before refusing.
There is no need to change the component graph, to add dependencies between independent checks
or a runner of your own. For safe parallelism, declare the actual
`buildResourceLimits.memoryMb` of the command. An unavailable measurement or an impossible
single budget gives `local-build-memory-refused` before the run. The production ceiling
is not emulated; the payload keeps the `non-transferable-local-check` note, and an unknown
single-command peak and external concurrent load remain an explicit boundary of admission.
A transport invocation with `--evidence-out` remains a separate strict boundary and, without a real
node enforcement context, rejects such a command.

## Suite upgrade

Suite adoption is separate from product release:

1. Run native `devkit consumer-update . --issuer <origin-node> --dry-run`; it resolves
   signed stable (or an exact tag/digest), stages and verifies the three immutable assets
   of the single-package suite, then
   reports the transaction without applying it or calling GitHub.
2. Run the same native command without `--dry-run`; the verified target updater applies the
   official transaction, records origin provenance and installs every receipt-owned boundary.
3. Update the single consumer-owned `suiteDigest` pin and regenerate Quality evidence using the
   exact commands printed in `Next:`.
4. Run the project gates, `verifySelf` and the first adoption rollout. Release gates still execute
   independently on the prepared immutable candidate.

An installed updater older than signed channel statements bootstraps through an exact retained
compatible suite first. For `v0.17.16`, install exact `v0.17.18`, then resolve stable normally;
manual asset replacement is not an adoption path.

Normal product releases do not run doctor/updater and do not mutate committed quality evidence.
Per-release evidence is a production receipt, not a second Git commit.

Operator detail reads follow lifecycle evidence rather than production paths. A retained
`release.lifecycle/v1` record may expose `payload.logArtifact`; pass only its cursor, digest and
attempt identity to `release-log-read`, with bounded byte/line pagination. Consumers must not add
SSH `cat`, arbitrary log paths or shell wrappers. Missing/expired/corrupt log detail does not
reinterpret the attempt or receipt verdict.

There is no tracked generated evidence to prepare: derived files are judged by `devkit quality check`
in the gate, on the bytes that are released, and `defineReleaseProject({ generatedEvidence })` and
`snapshot.refresh` no longer exist. `bun run release:check` runs on an
isolated capture of the working tree.

A green `release:check` also asks what a deploy refuses only after its tag is published, whether
the project keeps a runner calling `runReleaseProjectCommand` or runs `devkit release` directly:

- for a project with a runtime manifest, the passport states every half of the placement: ports
  (`environmentNames.ports` or a site's port in this environment) and routes
  (`runtimeManifest.routes`) are declared, or `.passport.json` says why there are none —
  `"domain": { "placement": { "ports": { "notApplicable": "<reason>" } } }`; the node refuses
  the same candidate as `application-passport-incomplete` before it issues anything;
- every site the passport places on a role reaches a role that reads its port
  (`portEnvironmentName` of a managed role, `portEnv` of the process), or the check refuses
  `runtime-placement-unreadable-role` as the node would;
- it packages the runtime program the way a deploy packages it, so a program that imports two
  StitchKit installations (the release integration's and the root's) is refused here;
- for a project with a release unit and a database, it judges the migrations added since the last
  release tag as production will, naming every migration without the verdict production asks for;
- it reports the space a release needs on the node: the built candidate plus the project's
  free-space floor (`retention.minimumStartFreeBytes`); the node's profile may declare a larger one.

## Production layout

```text
/srv/<project>/
  current -> releases/<sha>
  releases/<sha>/
  repository.git/
  state/
    deploy.lock
    runtime/
      attempts/
      receipts/<sha>.json
      runners/<sha>/        # the runner a rollback to <sha> runs; kept for every release that
                            # served, removed by cleanup with its release root
      releases/<sha>/       # runtime-writable state
      database-maintenance/
        <sha>.json           # durable compatibility/backup/recovery state
      maintenance/
        intents/<sha>.json  # durable cleanup requests
        receipts/<sha>.json
    caches/
      prepare/              # optional digest-bound dependencies/generated artifacts
    logs/
```

No global deploy daemon, user, CLI installation or self-hosted Actions runner is required. A
production-host workspace revision may be captured from the project clone and published with
`bun run deploy --local`; it still creates a new exact immutable release outside the clone.

## Required acceptance

- exact SHA and suite identity verified;
- frozen tooling/application boundaries install;
- full project gates pass;
- first rollout activates canonical immutable process bindings;
- process/output reuse and runtime-state declarations match the project topology;
- all required probes and fresh verification pass;
- old release workflow/scripts are removed in the same cutover;
- the next separate comment-only release supplies steady-state timing evidence.

## Hosted source execution and independent trust

The official `release/templates/consumer/deploy.yml` receives the published public origin
through an approved Actions artifact. Set the vars `DEVKIT_ORIGIN_ARTIFACT_NAME`,
`DEVKIT_ORIGIN_REPOSITORY`, `DEVKIT_ORIGIN_APPROVED_RUN_ID`,
`DEVKIT_ORIGIN_APPROVED_VERSION`, `DEVKIT_ORIGIN_SUITE_DIGEST`; secrets
`DEVKIT_ORIGIN_READ_TOKEN`, `DEVKIT_ORIGIN_PUBLIC_KEY` and `SSH_KNOWN_HOSTS`.
The public key and the host pins are issued by the operator independently of the downloaded candidate.
The artifact's content is a signed filesystem origin: manifests, objects, channels,
revocations; private signing keys are not part of it. `bootstrapHostedConsumerOrigin`
verifies the signature, the approved version/digest and the origin policy before installing the
machine profile. A missing origin, a foreign key and a mismatching digest stop the
job before prewarm/deploy. SSH runs with `StrictHostKeyChecking=yes`; a keyscan
of the target endpoint does not replace the approved pin.

`gates --evidence-out` runs only explicitly declared `execution: 'source'`
gates. Target gates and the monolithic gate remain on the target node. If there are no source gates,
no new receipt is created; the previous file of this invocation is removed before the run.
The local executor reports resource admission as `not-enforced`: this is not permission
to weaken the memory/CPU enforcement of the target node.

The new transport receipt v4 is issued only for sealed engine execution. The writer
accepts `project`, `execution`, `runnerFile`, not arbitrary `gates: string[]`.
The SHA/tree digest, the bundled runner bytes, the tool identity and the full gate declaration
(including args, cwd, dependencies, phase, reads, execution, resource class/limits)
form the identity. The hosted and direct paths use the same acceptance boundary;
a source proof satisfies only the source prerequisites of this candidate, and target
execution is kept. Historical v2/v3 receipts remain readable.

## Unsuccessful terminal result

If the native attempt is already `verified` and the operator ended with a read or serialization error,
`bun run deploy result --sha <SHA> --attempt <UUID> --invocation-id <UUID>` reads the saved
facts. `--local` chooses the local runtime, `--json` returns `release-terminal-result/v1`.
SDK: `readReleaseTerminalResult({ config, request: { sha, attemptId, invocationId } })`.
For deploy and auto, `association: receipt-bound` binds the archived attempt to its lifecycle receipt
and the recorded report. For a manual rollback, `association: rollback-attempt` reads the report of
the current check from the exact archived attempt and returns the attempt ID of the retained runner.
The command only reads the saved outcome. Native success and the earlier operator failure remain
separate facts.

A launcher failure reads the immutable attempt through the exact invocation pointer and
checks the invocation ID, SHA, attempt ID and terminal status. The CLI keeps the stages,
plan, database evidence, process actions/decisions, activation, recovery and report
references of this attempt. A timeout or an unavailable archive remains an unknown,
not a fabricated successful/failed observation of another invocation.

Current transition records have the schema `release-transition/v4` and a required `summary`: an unknown
component switch is `switched: null`, an unknown serving impact is `unknown`.
Equality of `current` to the previous SHA does not by itself prove a rollback. Before the reader changes, the v1/v2 queue is processed by the previous reader or moved into an immutable
evidence archive without changing the bytes; the current reader knows only v3. The consumer handles null/unknown. Activation facts and the final serving state are distinguished: an activation
followed by a proven recovery keeps both events.
A refusal of an incompatible wire schema is called `release-transition-schema-refused`;
`createDirectoryInbox` keeps this name in `rejected.detail` and moves the original file to `rejected/`.

### Availability and refusal before activation

The transition's `serviceAvailability` is the same evidence as in the release result: a duration remains an upper bound on the measured grid, a missing measurement carries `null`. The shared native-free leaf does not import the release engine. Before switching the reader, process or archive the old v2/v3 inbox without changing the bytes; the new reader refuses by name.

A source gate failure belongs to the `candidate` and carries launch evidence with the exact invocation and SHA. Only the absence of a launch, or a correlated terminal attempt with stages strictly before `activate`, proves that activation did not start. Then the known predecessor is kept even when a subsequent read is unavailable; an incomplete observation of a started activation remains `unknown`.

The calendar naming commit's subject is the leading item of the notes it fixes to the version (one line, without its closing full stop); only when the notes name no such valid line does it keep the subject of the committed work source that entered it directly, so a gate fix committed last does not name a version of many changes. `DevKit-Release-Source` is the chosen Git trailer for producer provenance, not text from the body and not a fallback. Repeating the preparation of the same source keeps the identity; a new composition on top of the naming commit without new work gives synthetic-source. The historical internal subject `chore(release): version …` is not a public summary either.
