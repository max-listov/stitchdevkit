---
title: Own runtime generation and strict descriptor verification
description: Each generation's own environment and systemd boot declaration, strict verification of the retained descriptor, wire service declarations, and rollback.
type: architecture
status: active
created: 2026-10-02 17:03 +07:00
updated: 2026-12-09 21:23 +04:00
---

Every release stores `runtimeGenerations` in `.release.json` and in the rehearsal receipt.
The descriptor (`runtime-generation/v1`, `packages/sdk/release/src/runtime/generation-contract.ts`)
contains the source SHA, a separate digest of the declaration, the permitted process environment
references, the required state paths, database names, the managed identity flag and the exact boot
configuration: `executable`, optional `interpreter`, optional `launcherSha256`, optional
`interpreterArgs`, `args`, and `cwd`. On the node, `releaseRoot` and `stateRoot` are bound; the
values of issued database secrets are not written into the descriptor.

When a managed systemd role omits an explicit `launcher`, the release installs the gate's Bun
binary atomically into `<nodeStateRoot>/runtimes/bun-<version>-<sha12>/bun` (`0755`, owned by
`root` when installed as root) and pins both the resolved `interpreter` path and its SHA-256
(`launcherSha256`) inside `boot`. Strict generation verification (`verifyRuntimeGenerationLauncher`)
checks that installed binary on disk and refuses missing files, symlinks, or digest mismatches by
name (`runtime-generation-launcher-missing`, `runtime-generation-launcher-invalid`,
`runtime-generation-launcher-digest-mismatch`). The environment values of the previous process are
kept in the process binding and are verified against its descriptor.

Adding, removing or renaming `statePathsEnv` in the next source changes the candidate's contract.
A running predecessor is verified against its own declaration; rollback restores its environment,
unit definition, and boot configuration. Observed environment names on a running predecessor never
become the new allowlist. A foreign SHA or release root, a missing required variable, an unexpected
variable, or changed `args`, `executable`, or `cwd` remain reasons for refusal before any serving
mutation.

## Consumer declaration

Systemd is the process supervisor (`createSystemdSupervisor` or managed application declarations via
`defineApp` / `defineManagedApplicationRelease`). Each systemd binding stores the generation
descriptor together with its rendered unit definition evidence (`supervisorDefinitionSha256`).

```ts
const process = {
  name: 'web',
  executable: 'services/web/server.js',
  interpreter: '/usr/local/bin/bun',
  args: ['--port', '3000'],
  cwd: 'services/web',
  statePathsEnv: { NATIVE_CACHE: '/srv/example/state/build-cache/native' },
  stopTimeoutMs: 310_000,
  environment: { NODE_ENV: 'production' },
  // Other process fields: outputs, logs.
};
const supervisor = createSystemdSupervisor({
  processes: {
    web: {
      unit: 'example-web.service',
      boot: {
        launcher: '/usr/local/bin/bun',
        launcherArgs: ['--bun'],
        user: 'app',
        group: 'app',
        stopTimeoutMs: 310_000,
      },
    },
  },
});
```

`interpreter` (or `boot.launcher` on a systemd binding) is the absolute path to the declared
executable for a script entrypoint; a native binary has no interpreter. When a systemd boot binding
declares `launcherArgs` (for example `['--bun']`), those arguments are recorded in the generation
descriptor's `boot.interpreterArgs` and placed before the entrypoint in the rendered systemd unit.
The optional `launch: 'command'` field on `boot` is retained in `RuntimeGenerationSchema` only so
sealed historical generations parse without altering their digest.

`stopTimeoutMs` (optional, integer, `1..605_000`, `packages/sdk/release/src/contract/stop-timeout.ts`)
declares how long the supervisor waits for a process to exit after signalling it (rendered as
systemd `TimeoutStopSec` from `boot.stopTimeoutMs` or the managed application `shutdown` budget).
The field is part of the `process` generation descriptor and of its digest; omitting it leaves the
serialized descriptor without the key.

`environment` holds the static values the process reads (for example `NODE_ENV`). They are part of
the `process` descriptor and its digest, the binding carries them with the declared values, and the
binding check refuses if the process has a different value. Only values that may stand in source
belong here: secrets live in the node's environment file. A name owned by the engine or the node
(`DEVKIT_RELEASE_*`, `stateRootEnv`, `statePathsEnv`, `portEnv`, database names, or wire socket
environment variables) is rejected by project validation.

A process may declare `wireServices` through the shared `WireServiceSchema`: service id, the
canonical relative descriptor inside an immutable output, endpoint path, and the name of the socket
environment variable. The list is optional without a default so an absent field keeps the bytes and
digest of the previous generation. Instead of the full form, a process may name a kit package
(`{ kit, projectId }`): the generation stores the request, and the explicit form is supplied each
time by the manifest of the kit installed in that generation's release root, so the socket,
environment and declaration agree at descriptor generation, start, publication, and withdrawal.

Before sealing a candidate, `writeWireKitDescriptors` resolves every kit in the candidate release
root, runs the shared resolved wire-service validation (`validateResolvedWireServices`) in both
systemd and non-systemd modes — refusing duplicate service ids, descriptors outside outputs or
inside `runtimeStatePaths`, and `socketEnvironment` collisions with `portEnv`, `stateRootEnv`,
`statePathsEnv`, `environment`, database names, `DEVKIT_RELEASE_*`, `PATH`, activation context, or
sibling services — writes descriptors for built outputs, and verifies every descriptor readback.
For managed systemd units, each unit receives a private `RuntimeDirectory` (`0700`), passes the
socket path in the declared `socketEnvironment`, declares the service in `ExecStartPost` after the
listener opens, and withdraws it in `ExecStopPost`. Example and refusal boundaries:
`packages/sdk/release/README.md`, section `Wire services of a process`.

## Generations without a descriptor

Every retained or serving generation must have `runtimeGenerations` in its own `.release.json`.
A missing or invalid descriptor raises `Historical runtime generation is unproven` before serving
processes change. The next candidate's declaration and a local additional record do not replace the
proof of a generation. The only exception is a new candidate of the same SHA and release root whose
metadata has not been written yet: the descriptor is created from its own declaration and then
stored by the ordinary engine.

## Verification

`bun scripts/runtime-generation-conformance.ts` packs the package, installs the archive into a
separate consumer and checks resolution outside the source workspace. The list of the lane's tests
is described once (`scripts/runtime-generation-lane.ts`), and the run uses `--parallel=<n>` workers
(by default as many as coverage uses). The packed variant of the tests is obtained by substituting
literals, and every substitution must find its literal exactly once: a stale literal stops the lane
instead of silently running the sources. Controls check systemd historical env and boot
verification, add/remove/rename transitions, negative args/cwd/executable checks, rollback, refusal
of missing or tampered generation descriptors, and immutability of failed receipts.

An additional full engine control runs `runRelease(auto)` through the archived SDK: old env and boot
→ new required cache in build and runtime → refusal of the post-activation probe → rollback of the
exact old env and boot. It checks that the generation digest matches in metadata and receipt, that
the owned manifest digest matches, and that the lifecycle receipt and archived failed attempt stay
unchanged. `runRelease({ command: 'verify', sha: expectedActiveSha, ... })` uses the owning fresh
verifier and issues a separate verified attempt without rewriting the original failure. Systemd
host actions in this control are replaced by an isolated driver; engine, filesystem, and SDK are
real. Real host systemd behaviour is verified separately by the native lane (`scripts/native-conformance.ts`).

## Dependency-aware stop and systemd wave ordering

`process.dependsOn` names the services a process needs until its shutdown drain finishes. The
entire dependency graph is validated before activation. Stop waves put dependents first and run
independent stops concurrently (`processStopWaves`); rendered systemd unit files also carry sorted
`After=<depUnit>` directives (without `PartOf=` or `Requires=`), and start and recovery waves bring
up providers before dependents. A retained registered dependent prevents stopping its dependency.
The effective stop graph includes both the next declaration and authenticated predecessor runtime
generations, so removing an edge cannot remove a running worker's requirement.

During a disruptive activation or rollback under systemd, failed activation retains the observed
stop records, captured predecessor bindings, installed unit checkpoints, and candidate-start or
current-switch progress so `recoverSystemdActivation` restores predecessor units and bindings
in provider-first wave order. For single-instance roles behind the node's traffic switch,
disruptive restart holds a bounded switch pause around the in-place unit restart and resumes once
health checks pass. Ordering shutdown does not by itself guarantee durable application work or
measure public availability: applications own their drain, and HTTP interruption needs an external
sampler.

## Historical maintenance archives and recovery boundaries

Completed maintenance journals of other SHAs are read for conflict admission through the shared
journal envelope. Historical process proofs remain opaque data: they do not become execution
authority for a new candidate and are not rewritten. For an immutable recovered archive, the
receipt checksum, pointer, source digests, backup, migrations, and verification SHA are checked;
the archived activation payload does not serve as a restart permission. An incomplete record
without a verified recovery receipt, and a selected current SHA, require the strict execution
contract.
