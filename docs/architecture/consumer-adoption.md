---
title: Consumer adoption and updates
description: One self-contained DevKit artifact and an atomic update of its installation boundaries.
type: architecture
status: active
created: 2026-08-09
updated: 2026-12-12 14:20 +04:00
---

# Consumer adoption and updates

## Registry npm adoption

A consumer that installs the public `stitchdevkit` package from npm pins an exact semantic version in
its root, workspace and standalone boundary `package.json` manifests (for example `scripts/release/package.json`
— no range specifiers such as `^` or `~`, and no version skew across manifests), commits `bun.lock` for
every boundary with npm SRI integrity hashes, and declares its local gate in `.devkit/gate.json` (or
relies on the default gate derived from root `package.json` `check` and `test` scripts via
`resolveConsumerGateDeclaration`) without `.devkit/dependencies.json`, vendored `.tgz` archives or a
machine origin profile (`/etc/stitchdevkit/origin-profile.json`). When migrating an existing
`origin-suite` consumer to public npm, remove `.devkit/dependencies.json` (and any retired
`.devkit/archives/`): while `.devkit/dependencies.json` remains present, `verifyInstalledRelease`
keeps the repository in `origin-suite` mode.

A project declares its release in one canonical root file, `devkit.config.ts` (`export default
defineApp({ ... })` from `stitchdevkit/app`), and runs `devkit release` without a handwritten
`scripts/release/runner.ts`. `resolveReleaseProjectModule` checks an explicit `package.json`
`stitchdevkit.releaseModule` first, then the conventional paths `devkit.config.ts`,
`scripts/release/project-config.ts`, `scripts/release/declaration.ts`,
`scripts/releases/project-config.ts`, and `scripts/releases/declaration.ts`.

Monorepos that keep a separate release tooling boundary beside their declaration (for example
`scripts/release/package.json` and `scripts/release/bun.lock`) use the **dual-install** layout
(`prepared-declaration` in `consumer-layout.ts`): both the root `package.json` and the release
boundary pin the exact same `stitchdevkit` npm version, `release:check` runs
`bun run release:prepare && devkit release check`, and no `runner.ts` competes with the generated
runner. `verifyInstalledNpmRelease` verifies every boundary's exact pin, lockfile SRI integrity, and
installed `node_modules/stitchdevkit` path (`installedPaths`). When `devkit release` runs from the
root installation and the declaration resolves `stitchdevkit` from its own verified sibling
installation inside the repository root (`installedPaths.includes(declared)` with identical version
and a verified bin strictly inside that package), `tryDelegateDualInstalledDevkitRelease` re-execs
that installation's `devkit release` transparently (guarded against loops by
`DEVKIT_RELEASE_DELEGATED=1`), failing closed into `release-runner-devkit-mismatch` on any version
skew, orphan `node_modules`, or symlink escape.

In this mode:

- `devkit verify [consumer-root]` validates the exact semver pins across declaring manifests, `bun.lock`
  resolution and SRI integrity, and installed `node_modules/stitchdevkit/package.json` versions;
- `devkit verify --signed-release [consumer-root] [--release-key <public-key.pem>]` authenticates the
  consumer's installed npm version and every lockfile boundary (`bun.lock`, `scripts/release/bun.lock`,
  …) against the Ed25519-signed GitHub Release (`SHA256SUMS`, `SHA256SUMS.sig`, and
  `stitchdevkit-<version>.tgz` SHA-256 → SHA-512 SRI integrity) using an external public key from
  `--release-key` or `STITCHDEVKIT_RELEASE_PUBLIC_KEY` (never falling back to an embedded key, and
  using `GH_TOKEN`/`GITHUB_TOKEN` only on the initial API origin for hosted GitHub Actions rate-limit
  headroom). This replaces `.devkit/dependencies.json`, `devkit hosted-archive` and custom shell
  verification scripts in hosted CI workflows;
- `devkit verify --gate [consumer-root]` runs the gate declared in `.devkit/gate.json` and records a
  local schema-3 attestation;
- `devkit doctor [consumer-root] [--json]` checks `installed-release`, `sdk-dependencies` (package-manager
  supply contract, dependency overrides, peer sharing, and pinned tool dependencies), lockfiles, gate
  declaration, release layout (`declaration`, `prepared-declaration` dual-install, or legacy
  `canonical`), and operational declarations without requiring `.devkit/dependencies.json`. When
  legacy release files (`scripts/release(s)/project-config.ts`, `declaration.ts`, `prepare-config.ts`,
  `runner.ts`, `deploy.ts`, `bundle.ts`, `package.json`) remain on disk, `devkit doctor` emits a
  non-blocking advisory warning (`declaration-layout-migration`, `status: 'warning'`,
  `blocking: false`) with a tailored starter `devkit.config.ts` (`defineApp` from `stitchdevkit/app`)
  and exact migration commands. When the discovered release module (`devkit.config.ts`,
  `scripts/release(s)/declaration.ts`, or `stitchdevkit.releaseModule`) loads cleanly and declares a
  `stitchdevkit/release/library` `LibraryReleaseDeclaration` (object or factory) with no app project
  export, `devkit doctor` records a passing `release-engine` check instead of failing app-only
  observation/manifest/host-apps checks, while broken or invalid modules still fail closed. Both
  `devkit doctor --help` and `devkit verify --help` print usage and exit `0`;
- `devkit consumer-update [consumer-root] [--version X.Y.Z] [--check]` on a host configured with
  `surfaceUpdateSource.kind === 'github-releases'` and no local `origin-profile.json` reads the
  Ed25519-verified GitHub Release of `--version` (its tag `v<version>`) or the latest one, and
  installs only the archive that release signed: before anything changes it downloads the registry's
  archive for that version and refuses it as `consumer-update-npm-archive-not-signed` unless its
  SHA-256 is the one in the signed `SHA256SUMS` (and as `consumer-update-npm-integrity-mismatch`
  unless its SHA-512 is the integrity the registry declares), and after the install it refuses a
  `bun.lock` whose integrity is not that archive's (`consumer-update-npm-lock-integrity-mismatch`,
  rolled back). It then atomically migrates
  legacy `origin-suite` manifests (retiring `.devkit/dependencies.json` and the receipt-owned archive
  while refusing unowned files in `.devkit/archives/`) or updates existing npm exact pins, runs
  `bun install` + `--frozen-lockfile` under `.devkit/update.lock` with full rollback on failure,
  verifies via `verifyInstalledRelease` and `assertConsumerSdkDependencies`, and reports
  `npmRelease` (`{ version, integrity }`) in `consumer-update-run/v1`. A corrupt `origin-profile.json`
  always fails closed without falling back to public npm. An update whose target is the installed
  version does not call itself `updated X -> X`: it says it is already at that version and where the
  version came from. Without `--version` that is GitHub's answer for the latest public release, which
  GitHub serves from a cache (`max-age=60` when measured), so in the minute after a publication the
  line says how to take the new release (`--version X.Y.Z`) instead of reporting an update
  (`unchangedVersionNote`, `packages/sdk/release/src/consumer-update/npm-update.ts`).

## The standard command

The installed native DevKit runs a consumer update with one command:

```bash
devkit consumer-update /path/to/consumer
```

The issuer is the Wire node named in the machine's origin profile (`issuerNode`), otherwise the
machine's own node; `--issuer <name>` is needed only to choose another one. `devkit update`
without `--dry-run` hands the application to this command itself when the command is installed on the
machine, and answers with its JSON and exit code; without `devkit` on PATH it names the command to run.
`--align` brings manifests that diverge from the suite pins into line with them (without it the
divergence is only reported and blocks `consumer-update` as `devkit-sdk-dependency-override`; a project
dependency newer than the pin is not a divergence, and a project Zod outside the peer range is
`devkit-sdk-peer-conflict`); the preview and apply verdict names these divergences and says that
`--align` writes them. On a clone without `.devkit/archives/` the archive is restored by
`devkit restore /path/to/consumer`. For a hosted GitHub Actions machine, npm consumers run
`devkit verify --signed-release .` with `STITCHDEVKIT_RELEASE_PUBLIC_KEY` (see the package README,
"Hosted checks"); legacy `origin-suite` consumers with `.devkit/dependencies.json` use
`devkit hosted-archive /path/to/consumer` to mirror the archive into the `stitchdevkit-archive`
release of their own private repository. A clone
of such a checkout — a `release:check` candidate, the working tree of a gate run — on a machine
without an origin profile takes the archive from the checkout itself, after checking it against the
digest from the receipt; a machine with an origin restores the clone from the origin.

The passport is read by the suite being installed before anything is written, and `--align` settles
what that suite asks of it in the same transaction:

| The passport | With `--align` | Without `--align` |
| --- | --- | --- |
| holds a key the suite refuses and whose whole migration is deleting it (`rules.fieldOrder`) | the key is removed | reported; the apply refuses before it writes |
| repeats what the suite says in `rules.headerFields` or `rules.requiredFields` | the entries are removed | reported; the apply refuses before it writes |
| owes `rules.vocabulary` and every label belongs to one ready vocabulary | the line is declared | reported; the apply refuses before it writes |
| owes `rules.vocabulary` and the labels belong to several ready vocabularies or to none | nothing is written; the update goes on | the same |

A passport owes the vocabulary when its rules read task bodies (`taskBodySince`, `taskEvidenceSince`,
`implementedRoleSince`) and the backlog holds tasks, or the repository keeps journals in `docs/epochs`.
No passport could declare it before the update, because a suite without the key refuses it. The
labels of the tasks and the journals together decide it, by the reading `devkit quality backlog
--write` makes. An undecided corpus is named with the ready vocabularies and that command, to run once
the suite is in. The preview, the verdict (`passportNotice`) and the update's report say each case.

`--dry-run` is used for a preview, `--json` for a machine result. The native controller itself
chooses the signed stable from the machine origin profile, verifies the exact suite and extracts the
package's declared bin target. The old installed updater takes no part in the mutation path; the
consumer creates no evidence and does not receive a signing key. A missing consumer gate yields
`adoption-required`, not an incomplete installation.

`--check true` selects the preview. `--check false`, `--check=false` and `--no-check`
select the ordinary apply, like the command without this flag; they do not disable the declared
consumer gates. The public CLI and the native controller proof parse an invocation with one
StitchKit parser and one request contract. Unknown/duplicate flags, a different
selected root/issuer and a preview invocation do not become a mutating owner proof.

`devkit update` updates the installed node surface. `devkit consumer-update` updates the
DevKit packages of one consumer. After an applied result, the independent consumer approval
pin and its ordinary gates remain the consumer's obligation; the update invalidates the previous
verification evidence and does not mean permission for its production release.

The outcome of `devkit consumer-update` is one of six statuses; `devkit update` answers with the same exit code 3 when pins remain:

| Status | Code | What it means |
|---|---|---|
| `applied` | 0 | the suite is applied, the follow-through (`quality:plugins`, verify) passed |
| `applied-action-required` | 3 | the suite is applied, but pins of the replaced suite remain in the consumer: `detail` lists `file:line` and, for a digest, the replacement value from the verified manifest of the new suite, then the follow-through commands. The updater does not edit pins |
| `failed` | 1 | not applied, or the follow-through failed; `detail` names the failed command, its code and the skipped commands |
| `adoption-required` | 1 | the consumer has not accepted an adoption precondition; `detail` names it |
| `dry-run` | 0 | the plan is built, nothing is written |
| `cancelled` | 130 | interrupted by the operator before application |

The receipt does not remember the replaced release. Pins of the previous release left in the tree are
found from two sources: the working state before the update and the receipt in `HEAD`
(`previous-release-pins` in `doctor`; the plan's `previousPins` field). A repeated run of the same
version sees the same pins, because `HEAD` still names the previous release; after the update is
committed, `previous-release-pins` passes. The result schema is in `stitchdevkit/release/artifacts`
(`ConsumerUpdateRunResultSchema`).

**Adoption and update do not delete consumer files.** The updater removes only receipt-owned DevKit
assets; the project's scripts, owner declarations and wrappers belong to the project even when they have
become superfluous, because "replaced" is a judgement the updater cannot verify on the project's behalf:
a script that ran a removed file may have needed an edit rather than a deletion. So
`previous-release-pins` names every such line as `file:line`, and for a `package.json` script that ran a
removed file it names the key and the line to edit. The project makes the edit; doctor changes not a
byte.

The `quality-gate` check does not parse the gate. It reads the witness left by a
`devkit verify` run, and so does not depend on the shape of the gate: a script, `bun --filter`,
a task runner with a strict environment (`turbo`), a nested `bash -c`, `;`, `||`, `env`, `--cwd` — all
of these reach one file the same way. There is no parsing of shell or Bun scripts.

How it works:

1. Under the gate lock, before the commands, `verifySelf` writes a run record beside the lock file
   (`<attestationPath>.lock.run`: nonce, realpath root, time). After the last command and the
   digest check it reads the witnesses (`<attestationPath>.lock.witness`) and erases both files.
   Both files are part of `gateLockFiles`: they enter neither the digest nor `git status`.
2. A successful `devkit quality check` looks for the run record **by the directory it stands
   in**: that directory's `.devkit/gate.json` names `attestationPath`, and the run record lies beside
   it. The environment is not used: a task runner with a strict env does not strip it. If there is no
   record, or it names a different root, Quality writes nothing. Otherwise it appends a witness: the
   realpath of the directory, the DevKit version and the sha256 of the `.passport.json` it judged by.
3. Attestation schema 3 carries `quality`: `{ witnessed: true, cwd, version, passportDigest }` when
   the witness of this nonce stands in the root, and `{ witnessed: false }` otherwise, together with
   the executing `devkitVersion` (and per-step `stepResults[].devkitVersion` for `steps`-based gates).
   An attestation is published only when every command returned 0 and the final digest equals the
   initial one, so both the witness and the recorded DevKit version belong to the same tree the gate
   passed.
4. `doctor` (`quality-gate`, `blocking: false`) reads `quality` from the attestation and executes
   nothing. `passed` — there is a witness, or the repository's `.passport.json` is accepted as a
   minimal identity/presentation passport (no local `rules`, `layout`, or `source`, valid against
   `PassportSchema`, and not `own-private` or `client-source`) and a current-schema gate attestation
   exists from `devkit verify`. `failed` — there is no witness for any other repository (Quality
   failed, stood only in a workspace package, did not run) or the gate has no attestation of the
   current schema. Attestation schema 2 is read neither as evidence nor as a witness: the gate must
   be run again (`devkit verify`); there is no compatible reading of two schemas. Which tree a run
   belongs to is told by the dependency state (`verified`/`stale`), not by this check. `gateReuseRefusal`
   enforces the same DevKit version match for both witnessed and unwitnessed attestations (using
   `quality.version` when witnessed, or the consistent `devkitVersion` / `stepResults[].devkitVersion`
   when unwitnessed, refusing unknown or conflicting DevKit versions).

What the witness does not prove. Quality run outside a `verify` run (in a terminal, in CI)
writes nothing. Quality that did not execute because of a task runner cache (a turbo hit)
leaves no witness, and the gate is honestly "not witnessed"; the cache of such a task must be
disabled. Quality in a container without access to `.devkit/` cannot append a witness. Quality in a
workspace package does not count: a witness is accepted only when `cwd` equals the root. A gate that
forges the witness itself is outside the threat model — just like a shim on PATH for any static check.
If the witness could not be written, Quality reports that with a line on stderr and keeps its own
exit code.

`devkit verify --gate` executes the declared commands in the consumer root through
a non-login Bash (`--noprofile --norc -c`). The caller's environment, including the order of
`PATH` and its explicitly set `BASH_ENV`, is preserved; login/interactive profiles
do not choose another tool instead of it. The runtime probe in verification and in both
read-only readers uses the same shell contract. A non-zero probe or command,
a change of the gate inputs and damaged dependency bytes yield no successful attestation.


The reference scan takes the list of files from Git with one `git -c core.fsmonitor=false ls-files -z
--cached --others --exclude-standard` under `LC_ALL=C`: an ignored directory is not listed, not passed
to Git and not read, however many files it holds. Tracked files, including those under
ignored roots, remain candidates. A nested repository, which `--others` returns as
one `dir/` line, is walked through the filesystem: its Git and its configuration are not
run, and a foreign or damaged nested clone does not bring the scan down. A submodule, a symlink and a
directory are not ordinary files; reading them is skipped. Candidates are read in batches of 32 in
parallel; one five-minute deadline is shared by the listing and the reading. Without a Git repository
the scan walks directories as a stream and excludes nothing; any other Git refusal (a missing
executable, a damaged index, a timeout, output larger than 64 MiB) is `git-list-files-failed` or a
command refusal, not an empty successful result. The application-import scan reads the same list,
without nested repositories and the passport's documentation roots.

## Owning admission

The consumer update uses `owner-file/v1` and one public StitchKit lock on
`.devkit/update.lock` (`withExclusiveLock` is called by the worker directly, without a wrapper). The
worker holds this same lock during admission, installation, follow-through and the completion of a
rollback. An unknown owner is not released by age. This lock is StitchKit `withExclusiveLock`
(`ownerlessGraceMs: null`), not the node's kernel `flock`: the native ownership proof relies on the
identity of the lock file, its heartbeat and the descriptor held by the worker, and the package core
(`src`) does not import `release`. A process that died between creating the file and writing the owner
leaves a file that the update does not take and names:
`holder that recorded no owner (unattributable)`. The operator removes `.devkit/update.lock` by hand,
after making sure that no updater of this consumer is running.

The admission receipt is issued by the release installed on the node, and it is read by the updater of
the target suite, so the node is updated before consumers: a consumer on suite 0.201.0 (receipt `v2`)
is updated only by a 0.201.0 node, and a consumer rollback (`--allow-downgrade`) requires a node of the
same or an older suite. A schema mismatch refuses with `Consumer update authority schema refused`, with
both schemas and this order in the text; details are in [node-update](./node-update.md).

The native installer writes a fixed controller descriptor with the exact installed executable
and digest. The launcher binds the immutable intent to the real PID/process instance,
the full argv/cwd, the consumer root inode, the independently approved origin key and the exact
signed target runtime. The target runtime is kept outside the consumer until the worker exits;
a signal to the parent does not delete the runtime in the middle of an installation or a rollback.

The worker publishes a generation/nonce-bound lease in the native owner state. The fixed
`devkit-status` reads a fresh proof only for `awaiting-admission`: it checks the real
parent/worker instances, the executable/runtime bytes, the root/lock inode, the open lock FD
and the full bounded snapshot of updater invocations. A partial or unavailable native
check means refusal. An empty registry of new launches does not prove quiescence.

Every installed updater (suite `0.196.0` and newer) takes one lock file `.devkit/update.lock`,
so an overlapping updater is cut off by the lock itself. An updater with a mkdir lock (suite older than
`0.196.0`) is not supported: the worker does not look for its processes, and a directory at the lock's
path refuses the locking.

The Darwin argv reader uses the measured kernel ARG_MAX with a hard ceiling of 2 MiB:
a larger request can yield EINVAL even for a readable live process. Losing the admitted
worker/controller revokes the proof. Diagnostics keep errno/PID without argv/env.

The issuer works in the existing resident node service `stitchdevkit.consumer-update-authority`
revision `1` through a separate Unix socket: one Wire service owns one socket.
On Linux this is `/run/stitchdevkit/wire/consumer-update-authority.sock`, on macOS
`apps/run/consumer-update.sock` in the installed application support root. Observation
and the runtime owner use their own sockets; no new daemon is required. The full Wire issuer
workflow requires an installed node surface of at least `0.196.3` on the issuer node.
The request contains only `leaseId`, `generation`, `nonce`; the caller comes
from the authenticated Wire ingress. The machine profile explicitly allows exact callers.
The issuer obtains its own nodeId through the SDK-configured Wire agent. For an exact
authenticated caller of its own node it reads the owning native status locally;
for other callers it performs only the fixed peer `devkit-status`. Both branches
pass the same proof checks. An identity or remote read error means
refusal. The issuer fetches the same signed package archive again from its origin, compares the digest
and repeats a fresh status immediately before signing. The consumer does not choose the
key, root, executable, env or evidence path. A local update does not require a separate
Wire shell grant for a node's call to itself.

An outer node calls no other node through the wire. When its zone mark (`/etc/stitch/zone`,
`readNodeZone`) says `outer`, `consumer-update` refuses an issuer on another node before a launch or a
call (`consumer-update-outer-node-refused`), and an issuer there refuses to read a caller on another
node (`consumer-update-issuer-outer-node-refused`); a machine without a zone is refused as well. The
machine's own node remains its issuer, and asking it reads no zone.

The Linux resident reads the host filesystem, including consumer roots in `/tmp` and `/var/tmp`.
Host mounts remain read-only; the issuer's reconstruction uses scratch only
in the verified issuer stateRoot. A refusal of a given lease is not mixed with neighbouring leases.
Before activating a new node executable, the installer checks the native process instance of the
executable itself: a lost native backend yields a refusal before the installed surface is switched.

An issuer refusal is a typed stitchkit envelope `{error: {code, message, retryable}}`. The caller is
a node of the same owner, admitted by name, so it is told the cause:
`409 consumer-update-issuer-busy` (the issuer state holds another admission of the same consumer) and
`409 consumer-update-owner-changed` (the owner changed while the target was being checked) — retryable;
`503 consumer-update-status-unavailable` (the consumer node was not reached or has no place) — retryable;
`502 consumer-update-status-refused` (the node refused the status read) — not retryable; an unexpected
failure is `500 consumer-update-issuer-failed` with its text, and the issuer log writes it with the
stack, the request id and the call's trace. The issuer's ingress writes every call to the node's
declared-ingress audit. The controller prints
`consumer-update-admission-refused: <status> <code>: <cause> (trace <id>)`, names a retryable refusal
once and asks again until the admission window expires. An issuer older than 0.270.0 does not type
its causes: stitchkit answers it with `INTERNAL_SERVER_ERROR`, and the controller reads that as a
status without a cause.

The response contains a signed receipt and the exact proof. The receipt is bound to the root/runtime,
a finite expiry and the proof digest. A repeat of one issuance returns the same bytes and expiry;
a retry does not extend the admission. The worker checks generation/nonce/lock and re-checks
native ownership under the held lock before the private transaction engine. The receipt
is delivered only into the owner state as the admission record of a live lease and is not published in
the consumer root: after a crash nothing is left to block the next update. The only
path of application is the worker under the owner lease; there is no public SDK application
(`applyConsumerUpdate`, `updateConsumerSuite`, `withConsumerUpdateLock`). The receipt is verified by one
function, `verifyConsumerUpdateAuthority`: the signature of an independently approved key, a finite
window, the root and the updater revision. A separate raw CLI apply without the native launcher prints
the instruction to run `devkit consumer-update`; dry-run remains available without admission.

A repeat of a delivered admission is refused: it is accepted only into a live lease with the same
generation/nonce, and the receipt is bound by the exact proof's digest to the identity of that lease.
After the launch completes the lease is deleted, and the same receipt admits neither it nor the next
launch.

A worker killed before settle (SIGKILL, OOM, power loss) leaves the lease, the records and the runtime
copy. Before creating a new launch, the controller releases such launches (`owner-reap.ts`):
a lease — when the exact worker instance is gone and the lease has not changed for longer than the
launch validity (until then its terminal state is read by the owning controller); a launch without a
lease — when its intent has expired; a runtime without records — when it is older than the launch
validity. A worker that cannot be checked is not declared dead. A pass looks at no more than
`REAP_SCAN_MAX` records, the rest go to the next launch; every release is printed as the line
`consumer-update released launch <id>: <reason>` with the worker's last phase. A worker killed in
`applying` or `settling` may have left the consumer tree partially changed: its lease is first
saved into `<consumer>/.devkit/update-crashes/` (no more than `CRASH_RECORDS_MAX` records, the oldest
go first; the updater itself does not delete a record), `consumer-update WARNING: …` is printed with
the record's path, and a launch for which a record cannot be written stays. The record is diagnostics
for a person: no code reads it, and the next update plans by the actual tree, because the plan
is derived only from the receipt, the package files and the target suite and shares no state with the
launch. The operator checks the tree with `devkit verify`. The ceiling of live leases alone
(`LEASE_INVENTORY_MAX`, `PENDING_LEASES_MAX`) stops being the date of a permanent refusal.
All budgets of the protocol are named once, in `budgets.ts`.

The updater runtime digest (`consumerUpdaterRuntimeDigest`) reads and hashes the root's bytes once
per process; a repeated call walks the identity of each entry (inode, size, mode, mtime, ctime),
answers from the first hash only when the identity is unchanged, and hashes again on any change.
The identity is not trusted within a ~100 ms window after the last edit: a rewrite within one
timestamp tick would preserve it.

The signing key stays with the origin owner. The setup on the issuer node is done once:

```bash
devkit consumer-update-issuer \
  --private-key /etc/stitchdevkit/origin-private.pem \
  --public-key /etc/stitchdevkit/origin-public.pem \
  --origin-root /srv/stitchdevkit-origin \
  --wire-socket /path/to/local-wire-agent.sock \
  --wire-node-config /path/to/wire-node.json \
  --state-root /var/lib/stitchdevkit/consumer-update-issuer \
  --callers <consumer-node>,<another-consumer-node> --json
```

Configure publishes the exact service declaration and the machine profile; after the setup
the owner applies it with one restart of the existing resident
service. The check takes into account the loaded binding and the `declarations.refused` list:
a loaded descriptor does not by itself prove that the service is available. The callers
list every allowed Wire nodeId, including the issuer node for local updates;
an apps profile nodeId does not replace the Wire identity. The consumer node
needs an installed native DevKit, an approved signed-origin profile and a declared machine
`releaseLifecycleTransport` with a local Wire library socket. A remote shell and additional
write operations on the consumer node are not required. A missing configuration/grant,
an expired receipt, incomplete observation or drift yield a refusal before mutation.

The fence holds on the supported update entrypoints. Arbitrary saved binaries to which the
operator separately left write permissions of the same user do not become
isolated from the filesystem merely because of the signature. The receipt
(`consumer-update-authority/v2`) is not by itself a single-use cryptographic token: single use is
given by the lease (generation/nonce) and its deletion after settle.

The low-level SDK `signConsumerUpdateAuthority` and
`verifyConsumerUpdateAuthority` (from `stitchdevkit`), together with the internal `origin` package entrypoint (`entrypoints.origin` -> `update-admission`), are meant for an
independently trusted owning policy. They produce no native proof and do not replace the standard
launcher. `consumerUpdaterRuntimeDigest(packageRoot)` computes the exact code/native-payload tree;
the approved origin key is set independently of the receipt. An ordinary consumer does not write such a
receipt by hand.

DevKit declares its own required exact dependencies; their ordinary graph is installed by the package
manager. The application's StitchKit and Ky need not match the tool versions and are not
peer requirements of the SDK. Zod is the only peer: `peerDependencies.zod` (`^4.6.7`) requires the
application to provide the library, so that the SDK and the application within one installation
boundary use one copy. Foreign imports/declarations are not rewritten into facade names.
Doctor checks the SDK's own bytes from the verified archive and the actual owner resolution with exact
pins, and for the peer — that the nearest installed copy is in range and that the SDK and the
application reach the same one (`devkit-sdk-peer-version-mismatch`,
`devkit-sdk-shadow-provider-or-stale-resolution`).
The service root `.bun-tag`, which Bun adds when installing a tarball, is not part of the archive-owned
bytes: the exception admits only a regular file with a bounded SHA-512 SRI. A symbolic link,
a nested tag, an unknown extra or a damaged own file get a refusal. If `.bun-tag`
is present in the signed archive itself, its bytes are verified on general grounds.
For the Bun-owned tag, reading admits a change of `ctime` from parallel hard-link churn:
the descriptor stays regular/no-follow, the limit is 95 bytes, the read length, the size and `mtime`
must match, then the SRI is checked. This is an explicit shared-inode policy; the other bounded reads
keep the strict `ctime` fence.
The application workspace graph stays independent. Root `overrides` and `resolutions` that
replace tool pins get a refusal before the updater writes and in doctor (`devkit-sdk-dependency-override:
<manifest> overrides["zod"] forces zod to X, the SDK installs Y`); a tsconfig alias and a closer copy
are named in `devkit-sdk-shadow-provider-or-stale-resolution` with the path that won.
Third-party bytes are not passed off as signed SDK bytes. An application that imports `zod`,
`stitchkit`, `ky` and other packages from the SDK's dependencies without its own declaration in its
installation boundary declares them itself (`<package>@<the version that was installed>`): without the
declaration such an import worked only thanks to the tool's hoisting.

The application's Zod and DevKit's Zod are one copy. A public DevKit schema is a real Zod 4 object
(`ReleaseProjectSchema`), so the application composes it into its own schemas (`z.object({ project:
ReleaseProjectSchema })`, `.shape`, `.extend`, `.pick`, `.options`) and derives the type through
`z.infer`; beside every root schema a type with the same name without `Schema` is exported
(`ReleaseProject`). The package's declarations name the application's Zod, not a second copy: the SDK
declares `zod` as `peerDependencies` (`^4.6.7`), the package manager puts one copy into the installation
boundary, and the updater refuses, before writing, a project that declared Zod below the range or forced
another version (`devkit-sdk-peer-conflict`, `devkit-sdk-dependency-override`; `--align` writes the
range). A project that does not use Zod gets the copy as a peer; it checks schemas through `parse`,
`safeParse` and Standard Schema (`~standard`). An application on Zod 3 is not supported by the SDK: the
package is written on Zod 4.

The public `/release`, `/quality`, `/runtime` and distribution leaves have separate
import boundaries. The runtime helper is native-free; the browser export does not reach the
Node/native operational graph. The SDK installation may contact a registry; offline installation is
not promised. Self-containment is checked separately for executable outputs, not for the whole SDK
installation.

CLIs are run by the names from `package.json.bin`: installation creates executable
`node_modules/.bin` entries. A JavaScript target keeps `#!/usr/bin/env bun` and the permissions
of the source file; a direct `bun file.js` does not check this contract. The target updater for
self-bootstrap is chosen from the bin declaration of the verified package. The packed gate reads
files and permissions from the tgz, and the release smoke runs every declared CLI through the shell PATH.

The packed `devkit update` is a separate standalone executable
`lib/entrypoints/update.js`: the bundler includes the runtime dependencies of this entry graph,
Zod among them. All emitted JS/native resources are inside `lib/`,
are part of the retained runtime digest together with the metadata; the own executable graph is
checked without an installed dependency inventory. On delegation the old
updater extracts one verified package archive into an empty scratch without `node_modules`;
the bin must run exactly in this environment, including `Bun --no-install`.
Library exports use the application's Zod (peer). The bin path is read from the signed package
metadata: the caller must not hard-wire `src/update-cli.ts` or `src/update-cli.js`. The location of the
standalone bin keeps the package root for revision-bound admission and access to the sibling native
payload. Admission is issued for the runtime digest of the **target** package that will actually
perform the mutation, not for the old installed caller. Dry-run requires no admission.

The packed regression runs the bin outside the consumer dependency tree and separately checks the
library import without manual application dependencies. The signed release smoke performs the same
isolated target dry-run with the verified suite identity; a check of the installed CLI alone
does not confirm cross-version bootstrap.

Old published updater/origin readers expect three packages and six origin assets
before delegation. They do not accept the new single-package suite: the published updater 0.223.0
answers the signed origin with `Internal release origin refused vX.Y.Z: corrupt-manifest`, and its
suite reader refuses a single-package manifest with the text `Too small: expected array to have
exactly 3 items`. The migration entry is `lib/entrypoints/update.js` from the signed 0.224 archive, not
the installed 0.223 updater; in the standard lane it is run by the native `devkit consumer-update`
after the canonical owner publisher has delivered the new reader/controller through an independently
approved source boundary. Then the target updater performs one standard transaction. A direct
run of unverified bytes, package aliases and a manual repair of the receipt are not migration.
`doctor` on a receipt before schema 6 refuses with the `receipt-layout` check and names the release
that migrates it.

Canonical signed envelopes are limited to 64 MiB, 1 000 000 nodes and depth 100.
UTF-16 ordering, integer keys, non-BMP text and the omission of object undefined are preserved.
`-0`, nonfinite numbers, accessors, sparse/undefined array entries, cycles and non-plain
objects are rejected: this is an explicit contract boundary instead of a lossy signature.

The neutral copyable topology and checklist live in `release/templates/consumer/`. After the initial
import cutover, canonical adoption starts with native `devkit consumer-update`: it resolves
the target release, verifies the exact current three-asset suite before mutation, applies one transaction
and installs every receipt-owned Bun boundary. The consumer then updates its independent
`suiteDigest` pin and Quality evidence, runs normal/frozen checks plus local `verifySelf`, and
releases through gates executed again on the immutable candidate. All archives live in one root
vendor directory; isolated release tooling owns a separate package file and lockfile whose
`file:` specs point back to that vendor.

The receipt's `packageFiles` lists manifests with the dependency, not install roots. The shared
doctor/installer/updater resolver determines workspace membership by `package.json`: a member uses
the lockfile of its workspace root, an independent package its own `bun.lock`. The presence of a
parent lockfile does not by itself mean membership. Every manifest is updated,
but install/frozen-install and snapshot/rollback of lockfiles are performed once per real
boundary. Manifests that define the topology are part of the preconditions: a change to them after
the plan is built requires a new plan, not an installation along stale paths.

The initial adoption of `stitchdevkit` is a separate task of the consumer
itself: imports, Biome extends and the receipt are rewritten explicitly. DevKit contains no legacy
aliases, consumer names or source-rewrite logic.

## Module map of consumer-update

`packages/sdk/src/consumer-update/` — 35 modules. Each exists for a named scenario;
the "Test" column names the test that turns red if the scenario breaks. A module without a scenario
is deleted, not kept "just in case".

No module wraps the locking: the worker takes StitchKit `withExclusiveLock`
directly with the `CONSUMER_UPDATE_LOCK_OPTIONS` options (`owner-state.ts`), DevKit's only decision
about it: age gives nothing (`ownerlessGraceMs: null`), the lock file is private (`0600`).
The behaviour of the primitive itself (FIFO, symlink and hardlink, PID reuse, cancellation) belongs to
StitchKit and is not tested in DevKit; DevKit's contract is pinned by one test,
`consumer-update-lock.test.ts`, and holding the lock in a real worker by the tests
`consumer-owner-native.test.ts`.

### Plan and application

| Module | Why | Test |
|---|---|---|
| `schemas.ts` | Zod contracts of the plan, the result and the receipt | `consumer-update-command.test.ts` |
| `plan.ts` | the plan from the receipt, the package files, the target suite, the lockfiles and workspace membership | `consumer-dependency-overrides.test.ts`, `isolated-sdk-update.test.ts` |
| `install.ts` | the first installation by an explicit ownership declaration | `consumer-owner-native.test.ts` (first adoption declared/undeclared), `initial-install.test.ts` |
| `locked-transaction.ts` | apply the plan and return all controlled files on failure | `consumer-owner-native.test.ts` (failed actual install rolls back) |
| `transaction.ts` | the worker's entry into the engine; `adoption-required` instead of an incomplete installation | `consumer-update-command.test.ts` (typed non-mutating requirement) |
| `update.ts` | dry-run: the plan and stale references without admission | `consumer-owner-invocation.test.ts` (a preview does not become a mutating proof) |
| `report.ts` | the text of the outcome and of the next commands | `consumer-update-command.test.ts` (names the stale pin) |
| `paths.ts` | containment of consumer relative paths | `initial-install.test.ts` |
| `migration-input.ts`, `plan.ts` | carry over the previous receipt-owned set and refuse on foreign manifests/assets | `test/consumer-canary.test.ts` |
| `stale-references.ts` | show pins with the old version or digest | `test/stale-references.test.ts`, `test/consumer-references-list-from-git.test.ts` |
| `follow-through.ts` | run the commands the update invalidated instead of printing `Next:` | `an-applied-update-runs-what-it-invalidated.test.ts` |

### Target and delivery

| Module | Why | Test |
|---|---|---|
| `fetch.ts` | download the suite and check the digest outside the transaction | `consumer-update-command.test.ts` (staging reuse, vendored refusal) |
| `update-target.ts` | target classification, installed version, downgrade refusal | `update-target.test.ts` |
| `origin-profile.ts` | the machine profile of the trusted origin (a root of trust, not consumer state) | `update-target.test.ts` (default origin profile) |
| `bootstrap.ts` | perform the mutation with the target suite's updater, not the installed one | `packed-updater.test.ts`, `consumer-update-command.test.ts` (delegates only across versions) |

### Owner protocol

| Module | Why | Test |
|---|---|---|
| `owner-contract.ts` | Zod: intent, lease, proof, status, admission | `consumer-owner-native.test.ts` |
| `owner-state.ts` | per-launch owner state records, the lock path and options | `consumer-owner-state.test.ts`, `consumer-update-lock.test.ts` |
| `owner-launch.ts` | controller: choose the target from the signed origin, move the updater into scratch, write the intent | `consumer-owner-native.test.ts` |
| `owner-worker.ts` | worker: lease, lock, heartbeat, waiting for admission, action, settle | `consumer-owner-native.test.ts` (SIGTERM during installation keeps the lock) |
| `owner-proof.ts` | native proof: parent/worker, lock inode and descriptor, the final check before mutation | `consumer-owner-native.test.ts` (drift: parent, generation, runtime, lock-inode) |
| `owner-admission.ts` | admission delivery, waiting, a repeat is refused | `consumer-owner-native.test.ts` (a delivered admission cannot be replayed) |
| `owner-invocation.ts` | parsing the controller's argv with the same schema as the public CLI | `consumer-owner-invocation.test.ts` |
| `owner-reap.ts` | release launches that cannot complete; without it the lease ceiling breaks admission forever | `consumer-owner-reap.test.ts`, `consumer-owner-native.test.ts` (SIGKILL, backlog beyond the ceiling) |
| `owner-crash-record.ts` | diagnostics only: a record of a dead worker's lease and a loud warning; no code reads it | `consumer-owner-reap.test.ts` (crash record written, kept on failure, newest only) |
| `owner-heartbeat.ts` | keeps the lock mtime "fresh" for updaters older than 0.196.0 and checks the inode drift of the held lock | `consumer-owner-native.test.ts` (held FD heartbeat, lock-inode drift) |
| `update-authority.ts`, `issue-update-authority.ts` | signing and verifying the admission receipt (`verifyConsumerUpdateAuthority` is one function) | `consumer-update-authority.test.ts`, `update-admission-issuer.test.ts` |
| `updater-runtime-digest.ts` | the updater code digest and the identity cache | `updater-runtime-digest.test.ts` |
| `budgets.ts` | every protocol budget with its reason, once | the budget consumers in the tests above |

### Process inventory and the previous updater

| Module | Why | Test |
|---|---|---|
| `owner-native.ts` | native process identity; check of the held lock FD | `consumer-owner-native.test.ts` |
| `owner-native-darwin.ts`, `owner-darwin-process-state.ts` | the same on macOS | `consumer-owner-darwin.test.ts` |

### What stays for the sake of a scenario

The scenario and the test that holds it; a module may be deleted only after its scenario is deleted.

| Scenario | What provides it | Test |
|---|---|---|
| A worker is killed with SIGKILL, the next launch passes | `owner-reap.ts`, `owner-crash-record.ts`, the lease in `owner-state.ts` | `consumer-owner-native.test.ts`: a worker killed with SIGKILL while applying leaves no authority residue, and the next launch applies |
| Accumulated orphaned leases do not block admission | `owner-reap.ts`, `REAP_SCAN_MAX`, `LEASE_INVENTORY_MAX` | `consumer-owner-native.test.ts`: a backlog of orphaned leases beyond the inventory ceiling |
| A repeat of a delivered admission is refused | `owner-admission.ts`, generation/nonce in the lease | `consumer-owner-native.test.ts`: a delivered admission cannot be replayed |
| A substitution of the receipt, root, digest or schema is refused | `update-authority.ts`, `owner-admission.ts` | `consumer-update-authority.test.ts` |
| Rollback of all controlled files when the installation fails | `locked-transaction.ts` | `consumer-owner-native.test.ts`: failed actual install rolls back |
| The DevKit lock: age gives nothing, the file is private | `CONSUMER_UPDATE_LOCK_OPTIONS` | `consumer-update-lock.test.ts` |

Checks that repeat within one admission repeat because the state between them can
change, and each one stands before a different action:

- the full process snapshot: before the lock (an early refusal), in the proof while waiting for
  admission and in the final check before mutation — three moments, three different states; on the
  ordinary path (the installed suite is not older than the owner protocol) it is not performed at all;
- `verifyConsumerUpdateAuthority`: on delivery (the controller process writes into the owner state only
  a verified issuer response), on the worker's read (the worker does not trust the owner state, which
  anybody could have written to), then in the final check — the receipt's expiry is checked at the
  moment of mutation, after the plan is prepared; three different processes or moments, not a repeat of
  one state;
- `consumerUpdaterRuntimeDigest`: the worker's own runtime and the runtime copy from the intent are
  different roots; repeated calls for one root answer from the identity cache by a stat walk.


## Consumer-agnostic boundary

DevKit does not know who installed it. The repository has no fleet registry, list of consumer branches,
cross-repository canary, dispatch or credentials to consumer repositories. Promotion checks
only the DevKit candidate and neutral fixtures. No foreign gate, env contract or production
runtime is a prerequisite of a DevKit release.

The consumer runs the updater itself, updates the independent approval pin, runs its own
gates and keeps production evidence in its own repository. If this path uncovers
a general defect, an identity-free regression fixture on the public contract is added to DevKit. The
name, configuration and lifecycle of the project that found the defect do not become part of DevKit.

The canonical decision and the forbidden kinds of coupling are recorded in
`docs/decisions/2026-08-14-consumer-agnostic-devkit.md`.

## Where the bytes come from

The preferred source of bytes is the signed internal release origin, not a local build or a foreign
copy of `.devkit/archives/`. The canonical consumer command resolves the signed `stable` or accepts an exact
`--tag`, materializes the suite into an external staging directory and verifies it before the update
plan, without the GitHub API, Actions or git transport:

```bash
devkit update /path/to/consumer \
  --origin /srv/stitchdevkit-origin \
  --trust-key /etc/stitchdevkit/origin-public.pem \
  --tag vX.Y.Z \
  --digest <expected-suite-digest> --dry-run
```

A suite comes only from a signed origin: any internal-origin refusal stops the update before consumer
mutation. The public GitHub Release holds the signed npm archive and never a suite, so it is not a
second place to read one.

### Default origin profile

A machine declares its signed origin once, in the fixed
`/etc/stitchdevkit/origin-profile.json` (`consumer-origin-profile/v1`: `originRoot` and
`publicKeyPath`; on macOS `~/Library/Application Support/StitchDevKit/origin-profile.json`).
While the profile is installed, `devkit update` without arguments resolves the **signed stable**,
not the mirror.

The profile is machine state, not consumer state: it names the origin and the trusted key and, when the
origin issues updates from another machine, that machine's Wire node (`issuerNode`, optional); never a
version, tag or project. Its absence is a **named outcome**, not a silent fallback: the command prints
what the mirror answered and why. A machine that has the profile installed never goes to the mirror
on its own — an unavailable origin is a refusal, not a reason to read elsewhere.

### Downgrade refused

The resolved target is compared with the installed receipt **before staging and before any mutation**.
A semantic version older than the installed one is rejected with a typed `downgrade-refused`, which
names both sides and the source of the answer.

The reason is how it looked without the check: a consumer on `0.18.2`, with a signed `0.18.12`
existing, received the offer `0.17.16` and a message about an ordinary `0.18.2 → 0.17.16` transaction.
A stale mirror marker is indistinguishable from a current one if nobody asks "isn't this going
backwards".

An exact old release is installed only by explicit intent: `--allow-downgrade` together with an exact
`--tag`. The intent names the version; a resolved stale marker never stands in for the decision —
`--allow-downgrade` without an exact tag does not help.

**Staging is always outside the consumer and its `.devkit/archives/`.** `.devkit/archives` belongs
entirely to the updater: it publishes the archive there and removes the previous one in one
transaction, and the byte-for-byte rollback works only from this state. Anything put or removed there
by hand falls out of the rollback.

The maintainer-side low-level path separates fetching a suite from its preview. It is needed for
a locally packed or already downloaded suite; apply goes through the native owner:

```bash
bun run consumer:fetch vX.Y.Z --origin /srv/stitchdevkit-origin --trust-key /etc/stitchdevkit/origin-public.pem
bun run consumer:update /path/to/consumer --suite /tmp/devkit-vX.Y.Z/stitchdevkit-X.Y.Z.manifest.json --dry-run
```

`consumer:fetch` refuses to write into `.devkit/archives/` and into a staging that holds foreign bytes,
and prints `version`, `sourceSha`, `suiteDigest` and the ready next command. The manual equivalent:

```bash
gh release download vX.Y.Z --repo <owner>/<mirror-repository> --dir /tmp/devkit-vX.Y.Z
bun run suite:verify /tmp/devkit-vX.Y.Z/stitchdevkit-X.Y.Z.manifest.json
```

The check is run from a DevKit checkout via `bun run suite:verify` (or programmatically via `verifyDevKitSuite` from `stitchdevkit`), not through `bunx` with an internal entrypoint name: `suite` is an internal package entrypoint (`package.json` `entrypoints.suite`), not a linked `node_modules/.bin` binary, and `bunx` with an uninstalled name looks in the registry for a package with that name instead of running the local verifier.

Direct `releases/download` URLs require an auth token: a private repository answers a bare `curl`
with `404`, and that looks like a missing asset, not like a denial of access. The standard path is
`gh release download` with an explicit `--repo`.

The verifier requires the exact asset set of the declared manifest: the current single-package suite
contains three files, the historical three-package suite seven. Several versions in one directory yield
`Suite directory has unexpected assets`. The updater verifies the new suite in a separate staging,
and determines the previous managed assets from the original receipt and the verified suite. A foreign
manifest does not become permission to delete: unexplained files require a separate decision.

Staging outlives the command on purpose: apply reuses what dry-run has already downloaded and
verified, without a second trip over the network. What was missing was saying so out loud —
`--dry-run` reads as a command that leaves no trace, so the filled directory came as a surprise that
the next run tripped over; in `--json` the path was absent, and in the document too. Now both output
forms name the staging and say that it was left and that deleting it forces a new download.

The provenance verified on download is put beside the suite **only when it is asked for**, and only
this repository's maintainer flow asks for it (`consumer:fetch` → `consumer:update`). Previously it was
written on every download, including the consumer CLI, where nobody reads it — and there it was
harmful: the directory of the historical three-package suite holds exactly its seven files, and any
updater older than the release that introduced this file lists the directory and rejects the eighth
entry. A consumer with an old updater got one working run and then a refusal claiming that the
directory held an unverified suite — about bytes this same updater had just downloaded and verified.
It reads like a substitution. And the rejecting updater is, by construction, exactly the one the
upgrade replaces, blocked by that same upgrade.

The refusal distinguishes the cases, because they are different problems: a directory with a verified
suite of another version is a stale staging path, a directory with unreadable bytes is what the refusal
exists for, and the right version with a foreign digest is a third. The version that lies there is
found by the manifest in the directory itself, not derived from the requested one: otherwise a good
suite of another version is checked as nothing, and the refusal talks about unreadable bytes that read
perfectly well.

When updating `package.json`, the updater edits exactly the member it changes and does not rewrite the
whole document. A full re-serialization is correct JSON and at the same time a total reformatting:
an array that fitted on one line comes back expanded, the consumer's formatter (from this same suite)
wraps the file, and the first thing the project does after a successful upgrade is to fix the
formatting after a tool that has just reported success. The edit is performed as a text splice and
checks itself by parsing back: it either yields exactly the requested document, or refuses and
gives way to re-serialization — correct and merely ugly.

The report counts lockfiles as files, not as install roots. A Bun workspace keeps one lockfile at
the root, so updating a workspace member reported `2 lockfile(s)`, the second of which appeared
nowhere: a reader who went looking for it could not tell a counting error from a file that failed to
be written. The check is existence, so the answer honestly depends on the mode: after apply it is what
was written, in dry-run what lies there and would be rewritten.

The consumer checks what it received by three fields of the suite manifest: `version`, `sourceSha` and
`suiteDigest`. They are also published with the release, so the check requires no trust in the
transport.

## Connecting observation epochs

Epochs are a journal in the project repository plus a reference point on the host; the design and the
commands are in [epochs.md](./epochs.md). Connecting:

1. Update the nodes to `NodeSurface` minor 4 (`devkit update`): the `node-epoch` command exists only there.
2. `epoch init` puts the templates (`docs/epochs/*`, `docs/operations/*`, `scripts/epoch-probe.ts`).
3. The `epoch` command of the project's release runner (`bun scripts/release/runner.ts epoch`, or
   `devkit release epoch` for a project that keeps only its declaration) reads the release
   declaration; logs outside
   node-owned logging are declared as exact files in the `epochs.extraLogs` field of this declaration,
   the subject probe in `epochs.probe`. For a project whose journal is already kept, `epoch open --adopt`
   writes the reference point from the header of the active journal without creating a new one.
4. In `package.json` — the `epoch:status|context|open|check|due` scripts; the subject probe is optional.
5. The first epoch is `epoch open --subject <name>`; the journal format is checked by `devkit quality epochs .`.
6. The optional alarm is `docs/operations/epoch-alarm/` (decided by `epochs . --due`, code 10 means it is time).

## Installation from scratch

The initial installation and an update are different initial states of one transaction.
`--install <declaration.json>` is used only when there is no `.devkit/dependencies.json`
and no package references to DevKit. An existing installation is updated without this flag;
deleting its receipt to get around the check is not allowed.

The consumer declares its real gates in advance in `.devkit/gate.json` — `devkit gate-declaration
<root> --scripts check,lint,test` writes it from the `package.json` scripts, and a first installation
without it refuses before writing anything (`consumer-install-gate-declaration-missing`) with exactly
this command. A repository with one installation boundary (DevKit in `devDependencies` of the root
`package.json`) does not need a declaration file: `devkit consumer-update <root>` without `--install`
declares it itself. Several boundaries take an install declaration:

```json
{
  "schemaVersion": 1,
  "packages": [
    { "name": "stitchdevkit", "packageFile": "scripts/release/package.json", "section": "dependencies" },
    { "name": "stitchdevkit", "packageFile": "package.json", "section": "devDependencies" }
  ]
}
```

The archive is placed in `.devkit/archives/` (the directory is in `.gitignore`), the receipt is written in
schema 6, and the directory is not configurable: the layout is one for all projects.

The updater is run from a trusted, verified release package installed in a separate
tool boundary; DevKit being present in the consumer is not needed for that. Before executing downloaded
code the operator checks the package digest against a trusted release receipt. The public API for an
already verified suite is `createConsumerInstallPlan` and `planConsumerUpdate` (a plan without mutation).
One path applies the plan: the native owner worker. The first adoption declaration is passed by the
controller: `devkit consumer-update <root>` without a receipt declares the ownership of one root
(`defaultConsumerInstallDeclaration`: `stitchdevkit` in `devDependencies` of the root `package.json`),
`--install <declaration.json>` names several boundaries — the controller reads the file, validates it and
calls `createConsumerUpdateLaunch({ ..., install: declaration })`; that writes it into the launch's
target record, the worker builds the plan from it under the same admission, and an update of an accepted
receipt topology takes ownership from the installed receipt. A first installation is verified by
the gates `devkit verify --gate` runs (`resolveConsumerGateDeclaration`): the repository's
`.devkit/gate.json` when it has one, else the default gate of its `package.json` scripts `check` and
`test`, and the install records the file as absent rather than writing one. With neither, the
controller answers `adoption-required` (`missing-gate-declaration`, like an update without them)
before the launch and before the issuer, says which script is missing, and names the command
`devkit gate-declaration <root> --scripts …`, which writes the file from the `package.json` scripts; the command's refusals are typed (`gate-declaration-exists`,
`gate-declaration-script-undeclared`, `gate-declaration-package-unreadable`).
An ordinary raw CLI apply does not issue itself an admission.

It works because **no break is silent**. A changed signature is a type error at
build time; an unconnected policy is a refusal by name with the exact line to write in.
A consumer cannot end up half-migrated without knowing it. The full list of breaks by
version, with texts one can grep for, is in
[CONSUMER_BREAKING_CHANGES](../../packages/sdk/CONSUMER_BREAKING_CHANGES.md).

```bash
# 1. Check the first-adoption declaration in advance, without mutation.
devkit update /path/to/consumer \
  --install /path/to/install-declaration.json --dry-run \
  --origin /srv/stitchdevkit-origin \
  --trust-key /etc/stitchdevkit/origin-public.pem \
  --tag vX.Y.Z \
  --digest <expected-suite-digest>

# 2. Materialize the policy from your own declaration: the rules and the configuration.
bun devkit quality plugins .devkit/plugins

# 3. Check that the policy is really active. A refusal names both the problem and the line.
bun devkit quality policy biome.json

# 4. Build and run your gates. Anything left over from the previous version will say so through types.
```

The order here is not decorative: step 3 exists precisely so that "the policy is connected" is not
a claim taken on faith. A configuration that lists the rules and does not extend the materialized
part forbids zero things while looking like it works — so the command refuses rather than
warns.

What reinstallation does **not** do: it does not touch `.devkit/gate.json` and does not invent a policy
declaration. Both are the consumer's decisions, and a synthetic declaration would make the
subsequent accountability check fictitious.

`--dry-run` returns the plan without consumer mutation. Apply checks the preconditions, verifies all
three suite assets, installs every declared boundary and writes only an **unverified** receipt.
A failed install restores the package/lock/artifact bytes and the previous `node_modules`; errors of
the restoration itself keep the staging and return a failure. Arbitrary side effects of
package lifecycle scripts outside these boundaries cannot be undone by the transaction. Gates and
`devkit verify` are needed separately: an install is not proof that the application was checked.

### First connection to systemd

A suite install does not change the runtime. A first managed release activates the declared systemd
units (`createSystemdSupervisor`) or static site (`createStaticSupervisor`). When upgrading an
existing host from a retained legacy PM2 manifest to `systemd`, the one-way migration bridge in
`engine/stages/supervisor-handoff.ts` deletes the predecessor manifest's PM2 process names once during
a `disruptive` activation (see [`systemd-migration.md`](./systemd-migration.md)); rolling back into a
retained legacy PM2 manifest fails closed with `runtime-target-kind-unsupported`. On a static site,
`recoverInitial` restores an interrupted first activation under the release lock.

## Update

This section updates the suite **in the project**: its dependencies, lockfile and declared policy.
The commands and resident services installed on the machine are updated separately through
[`devkit update`](node-update.md). The machine command does not rewrite the consumer tree; the consumer
command does not replace the check of the installed node generation.

The standard path is **one command from inside the consumer**. The `devkit consumer-update` command is
part of the installed node surface starting with 0.196.0. First update it through `devkit update`; after
that it can update a consumer on the old suite 0.191.0 without a DevKit clone and without a manual
receipt:

```bash
devkit consumer-update .  # 1. signed target, owning admission, transaction, install,
                                       #    then policy materialization, Quality evidence and verify
# 2. in the consumer, if the output named a stale pin: update it and run the rest of Next:
# 3. in the consumer: the ordinary gate, verifySelf, commit and release
```

After an applied update without stale pins, the owner worker runs the `Next:` list itself:
it prints each command, stops at the first one that fails, names the rest of the chain and exits with
a non-zero code; a command starting with `bun` runs under the Bun that applied the update.
The commands' output goes to stderr as a stream, no more than `FOLLOW_THROUGH_OUTPUT_RELAY_MAX_BYTES`
(the rest is truncated with the mark `follow-through output truncated`: the volume of output does not
refuse an already applied update), and the document gets `followThrough`. A dry run, a stale pin
and a required adoption run nothing. The transaction's install and each follow-through command
have explicit budgets (`INSTALL_COMMAND_TIMEOUT_MS`, `FOLLOW_THROUGH_COMMAND_TIMEOUT_MS`), not a
shared capture default.

`Next:` is a list that is executed without thinking, so it must be complete. First in it
stands **policy materialization**: the rules arrive in the suite but are executed from a copy in the
project tree, and an upgrade moves only the former. While this line was missing from the list,
a consumer who followed it literally got two green commands on top of the previous version's rules —
a new version and the old behaviour, and no command said so.
The commands are taken from the consumer's own scripts (`devkit quality plugins` and
`devkit quality update`), not invented: the script names belong to it. A project
that has no such script gets a refusal from `quality update` with the exact command —
see [quality-adoption](./quality-adoption.md).

Before any apply mutation the updater checks the fixed consumer-owned
`.devkit/gate.json`. Its absence or an invalid schema is returned as a typed outcome
`mode: adoption-required` with `requirement`, the fixed path and a link to the canonical
instruction. Staging inside the consumer, package rewrite, install and cleanup do not start.
DevKit does not create the gate automatically: the commands and excluded paths are the consumer's policy,
and a synthetic declaration would make the subsequent accountability check fictitious. Dry-run
remains available for viewing the exact update plan, but apply starts only after a real
consumer declaration.

**Verified target.** The new native controller itself extracts the declared bin
from the signed target suite and runs it through the Bun pinned by the installer descriptor.
The old updater from the consumer takes no part in apply. The historical self-bootstrap of the old CLI
keeps one hop for dry-run; an apply of the new target without a native launch token refuses
with the command `devkit consumer-update`. Extraction stays outside staging: a seven-file suite
keeps verifiable bytes.

### Scripts and automatic mechanical migrations

`devkit consumer-update` plans (in `--dry-run`) and applies safe, idempotent mechanical migrations
(`runConsumerMechanicalMigrations`, `consumer-update/mechanical-migrations.ts`, detailed in
[`release-explain-and-migrations.md`](./release-explain-and-migrations.md)):

- `align-passport`: removes retired `.passport.json` keys and declares unambiguous `rules.vocabulary`.
- `migrate-lint-to-universal-gates`: rewrites legacy `scripts.lint` in `scripts/release/` declarations
  to `universalGates`.
- `retire-boilerplate-release-runner`: classifies `scripts/release/runner.ts` (or a sibling
  `runner.ts` beside the declaration) via TypeScript syntax and token inspection. When the file is
  strictly the standard `runReleaseProjectCommand({ declaration, projectRoot, args })` boilerplate
  wrapper and the declaration does not export `releaseDeployConfig`, `consumer-update` deletes the
  boilerplate `runner.ts` and rewrites matching root `package.json` scripts to `devkit release`.
  Custom runner files are preserved with a warning.
- `.devkit/plugins/*.grit` re-rendering via `devkit quality plugins`.

`classifyReleaseEngineLayout` recognizes three adopted release layouts:

| Layout | `release:check` command | Boundary files |
|---|---|---|
| `declaration` (canonical) | `devkit release check` | `devkit.config.ts` (or conventional release module), no `runner.ts`, no separate release `package.json` |
| `prepared-declaration` (dual-install) | `bun run release:prepare && devkit release check` | declaration + `release:prepare` + separate release `package.json` pinned to the exact same npm version, no `runner.ts` |
| `canonical` (legacy runner) | `bun run release:prepare && bun scripts/release/runner.ts check` | declaration + `release:prepare` + `scripts/release/runner.ts` |

`gate`, `deploy` and `release:prepare` stay consumer-owned. There is no update script in the project:
`devkit consumer-update .` takes the machine's issuer. The updater reads consumers from 0.295.0. A
consumer on 0.239.0–0.294.x moves in two steps with the node's standard controller:
`devkit consumer-update . --version 0.295.0 && devkit consumer-update .`; without `--version` the refusal
is `consumer-update-source-too-old` with this command. A release before 0.239.0 declares no owner
protocol and is not a target this controller starts; a receipt of a schema below 6 is not read by this
generation.
DevKit does not derive a Wire grant from the package topology and does not replace the native
command with a path to the old installed updater. The consumer's own `gate` may be a product
check that the release graph calls to check the substituted suite. If there turned out to be more than
one edit, the layout is not yet version-free: `--dry-run` lists the remaining pins by kind
(`artifact name(s)` and `pinned digest(s)`), and each is eliminated once by the rules below, not on
every upgrade.

A maintainer can separately look at the plan of a suite already lying on disk
(usually one just packed from this checkout). These commands do not apply the update:

```bash
bun run consumer:fetch vX.Y.Z --origin /srv/stitchdevkit-origin --trust-key /etc/stitchdevkit/origin-public.pem
bun run consumer:update /path/to/consumer --suite /tmp/devkit-vX.Y.Z/stitchdevkit-X.Y.Z.manifest.json --dry-run
```

Apply is performed by the installed native controller with an independently issued admission.
An ordinary consumer uses one native command. The installation boundaries are taken from the
consumer receipt, not listed anew in every project.

⚠️ The version should not be mentioned in documentation prose: a `deployment.md` with the phrase
"consumes the immutable StitchDevKit `vX.Y.Z` suite" turns every upgrade into a docs edit. The current
version lives in `.devkit/dependencies.json`; refer there.

The low-level `consumer:update` requires an explicit suite path; `devkit update` gets
it from the just-verified fetch result for a raw dry-run. Preview, native apply and the
trusted owning SDK use one planner/transaction engine: the owner holds the
consumer-wide lock and builds the full plan from the suite manifest and the consumer-owned
`.devkit/dependencies.json`. Receipt schema 6 contains the signed release record as is, the path of the
single archive, `packageFiles[]` and `runtimeGraphDigest`. Receipts of schemas 4 and 5 serve as a strict
migration input and are no longer written. The suite manifest and archive are copied into a private
staging and verified again immediately before publish; the signed record is read from the machine's
origin and verified with the key the machine approved (`release-record-unavailable`,
`release-foreign-key`, `release-signature-invalid`, `release-revoked` are refusals before the first
write). Then the updater atomically publishes the archive,
rewrites the file specs relative to each package boundary, resets verification,
runs an ordinary and a frozen `bun install` in each unique boundary and requires the state
`unverified`. A dependency installation/verification error restores the controller-owned package files,
the receipt, the archive, the deleted files and the lockfiles byte-for-byte, then the frozen-install
brings back the real dependency trees. All paths pass lexical and realpath/symlink containment.
The receipt and its verified predecessor closure declare the previous assets and metadata.
The planner includes their identity/digests in the preconditions and the byte-for-byte snapshot, and
deletes only receipt-owned predecessor paths that are not in the target suite.
An already existing target asset is allowed only with the exact offered bytes; a differing
unowned target yields a refusal. An intact manifest, a canonical name or a valid archive outside the
receipt give the updater no right to delete. Unexplained files in the archive directory
cause `Unowned files in the DevKit vendor directory` before mutation. Their reconciliation
requires a separate owning action. After publish the exact-suite verifier must accept the
target directory; an error of the subsequent installation or check restores the original
receipt-owned bytes and dependency trees. Orphaned assets are not adopted automatically.
Packages that the receipt installed and the target suite no longer ships (the plan's `retiredPackages`)
leave the `node_modules` of each boundary together with their pins: Bun leaves such a copy in place,
and the old import would keep working. The copy is moved into staging before the installation and
returned to its place on any refusal of the transaction.
`--dry-run` returns the same versioned result without mutations. The human and `--json` summaries
contain the old/new suite identity, package files, lockfiles, artifacts, the reason for invalidation and
the next verification command. The command runs the local `node_modules/.bin/devkit verify`
from the exact installed package boundary through `bun --no-install`; an internal source path
and an ambient verifier from PATH are not used. The bin is installed by the
managed `stitchdevkit` dependency itself: it reads the fixed `.devkit/dependencies.json`, resolves the
archive only inside the consumer root and verifies the installed release (`verifyInstalledRelease`). So
the updater's result is executable even without a consumer-owned package script; absolute consumer paths
do not enter the JSON.

The standalone verifier separates the bounded directory-chain contract from the platform adapter.
Linux opens each child through the fd-bound `/proc/self/fd` and `O_NOFOLLOW`. macOS, which has no
procfs, keeps the whole parent chain open and for each directory/leaf performs
`lstat → O_NOFOLLOW open → fstat`, after which it re-checks the `device/inode/mode` of every open
parent and leaf. A substitution between inspection and open, or during the read, therefore ends in a
bounded refusal, not in a read from the new path. The receipt and the suite assets stay fixed-relative,
direct regular files with the previous byte bounds; there is no ordinary `realpath + readFile`
fallback.

The updater owns only what is listed in the receipt: the archive, the package files, the lockfiles and
the receipt itself. Everything with which the consumer pinned the release on its side stays with the
consumer; in the 0.227 layout there are no such pins by construction:

- **Versioned file names** (`candidate.identityFiles` in `project-config.ts`, pinned names in
  parity tests) pointed at a removed name. Now the receipt is declared, not the archive:
  `identityFiles: ['bun.lock', 'scripts/release/bun.lock', '.devkit/dependencies.json']` (the lock of
  every installation a runner takes `stitchdevkit` from is named, or the build refuses with
  `release-runner-lock-unbound`). `staleReferences` in the structured result
  and in `--dry-run` still lists such lines for a project that still keeps them.
- **Digests and identifiers** (`sha256`, `sourceSha`, `suiteDigest`, `manifestSha256`,
  pinned in tests) are no longer needed: a release is approved by the record's signature, not by a
  literal a person edits on every upgrade. A test that needs to know the installed release calls
  `verifyInstalledRelease({ root })`; `assertVendoredSuite` and the vendor directory digest check are
  removed. `doctor` (`previous-release-pins`) names every `file:line` where a value of the previous
  release still stands, and the command that removes it.

Both steps are performed before the gate run.

The full gate and `verifySelf` remain the next consumer-owned stage: the updater cannot
confirm a foreign production contract on the consumer's behalf.

The full production-release adoption contract, lifecycle, transports, probes, immutable
runner delivery, parity gate and recovery policy are described in
[`release-adoption.md`](./release-adoption.md).

## The dependency store holds only what is installed

Bun's isolated linker keeps one directory per package version under `node_modules/.bun` and never
removes one: after an update of a dependency both versions stay, through a frozen reinstall too
(Bun 1.4.5). On a node that takes a new version of a dependency every day the store is mostly
history: measured in one project, 6.7 GiB in 1021 entries no lockfile names against 2.2 GiB
installed.

`devkit dependency-store [root] [--check]` removes that history, and `devkit consumer-update` does
the same after its install. An entry goes only when both are true: `bun.lock` does not name its
package at its version, and no link reaches it — from the `node_modules` of the project or of a
workspace package, from the store's hoisted links, or from an entry that is itself kept. Either
alone is not enough: a source the lockfile writes in another form (a git repository, a tarball) is
kept by the link that installs it, and a link nobody cleaned is not what makes a version
installed. `--check` reports what would go and removes nothing; a project without an isolated
store or without a lockfile is left alone, because without a lockfile nothing says what is
installed.
