# The first transition from a PM2 predecessor without a declared stop window

An ordinary deploy refuses before the stop when the live PM2 row does not prove a sufficient
`kill_timeout`. Maintenance is a separate disruptive operation: it restarts
the **previous** authenticated program with a sufficient window. This operation does not start the candidate,
does not publish it and does not check it as a working product. The next deploy
passes the ordinary stop admission without exceptions.

This is the path for generations already bound to DevKit with a saved
`runtime-generation/v1`, `.release.json` and unchanged outputs. An unbound
process has no such recovery identity; the operation does not accept such a process.

## Supported PM2 contract

The operation is available only on Linux: the native resource proof uses `/proc` and a readable
cgroup v2 subtree. Other platforms get an explicit refusal before the scope is read.

The operation uses the stock `restart <pm_id> --kill-timeout <milliseconds>`.
PM2 applies this setting to the row synchronously, then calls stop and itself starts
the same retained boot. `--update-env` is not passed: the operator's shell environment
does not become the application's environment. The daemon is not patched; this path has no separate live setter
and no readback before the first stop.

Stock PM2 7.0.3 and 7.0.4 are accepted: the CLI version must match the answer of the existing
daemon's `getVersion`, and ten CLI entry/configuration/daemon files must match
the fingerprint of the supported source. An unknown version, a modified source,
another daemon or another scope gives a refusal before the restart. The exact executable is checked;
the command is not chosen again through the ambient PATH. The contract trusts the machine's owner
and the truthfulness of PM2 RPC: a hostile root that substitutes the daemon's memory and its
own answer about the version is outside this trust boundary.

Sources of the semantics:
[official restart API](https://github.com/Unitech/pm2/blob/v7.0.3/lib/God/ActionMethods.js),
[applying the configuration](https://github.com/Unitech/pm2/blob/v7.0.3/lib/Utility.js),
[signal/kill timeout implementation](https://github.com/Unitech/pm2/blob/v7.0.3/lib/God/Methods.js).
The 7.0.4 fingerprint checks the bytes of the published npm package `pm2@7.0.4`,
matched against the [official source](https://github.com/Unitech/pm2/tree/v7.0.4).

## Native API

Both the API and the Zod contracts (`Pm2PredecessorMaintenanceRequestSchema`, `Pm2PredecessorMaintenanceReceiptSchema`) are in `stitchdevkit/pm2-predecessor-maintenance`.

The owner runner uses the **real** `ReleaseOptions` of the rehearsal prepared on this
node: `command: 'deploy'`, SHA, sealed plan, `candidateDigest`, `runnerSha256`.
Composing a `candidateReady: true` flag in their place or inventing a gate
receipt by hand is not allowed. `validateRehearsalReceipt` rechecks the candidate, its outputs,
identity files, gate evidence, runtime manifest, current and the seal's validity period.

```ts
import {
  capturePm2PredecessorMaintenance,
  inspectPm2PredecessorMaintenance,
  runPm2PredecessorMaintenance,
} from 'stitchdevkit/pm2-predecessor-maintenance';

// options is the same checked native deploy input, obtained after the rehearsal.
const request = await capturePm2PredecessorMaintenance({
  options,
  processes: selectedProcesses,
  acceptsDisruptiveInterruption: true,
  reason: 'First transition from a generation without a sufficient live stop window',
});
// Save the request in an owner-controlled file before running it.
const receipt = await runPm2PredecessorMaintenance({ options, request });
const recovery = await inspectPm2PredecessorMaintenance({ options, request });
```

Capture sends no signals. The request binds the candidate identity, the UID,
the canonical `PM2_HOME`, the daemon's native epoch, the executable/source contract, the pm_id,
PID and native epoch of each application, the runtime-generation digest and the row digest.
The window is the maximum of the declared old/candidate budgets and the live budget already observed:
the operation does not reduce an existing timeout.

All selected rows and the full dependency selection pass admission before the first
restart. After the durable `issued` and immediately before the command, the scope, the row
and the native epoch are checked again; a fresh resource forest capture is kept
in the receipt. A foreign restart or a change of the retained bytes stops the operation.
The kernel deploy lock excludes a concurrent DevKit deploy. External PM2 writers
must respect the same maintenance window: PM2 restart offers no atomic
compare-and-swap on the native PID, so an external change between the last read
and the RPC cannot be forbidden by the client. An epoch change in the readback means a refusal. The journal is taken from the actual
`/proc/<daemon-pid>/fd/1` of the existing daemon and must be a regular file of the same
UID; a custom log path is not replaced by an assumption about `<PM2_HOME>/pm2.log`.

## Result and recovery

The receipt is kept in the owner runtime state:
`state/runtime/pm2-predecessor-maintenance/<request-id>.json`, mode `0600`.
It holds no full process environment and no keys.

Row states: `queued` → `issued` → `restarted`. `issued` is written before the
restart. `restarted` requires a fresh old-generation identity, a new PID,
a sufficient timeout, exactly one restart, a raw code/signal from the PM2 journal,
a permitted exit contract and the absence of all previous native lifetimes, process groups
and captured socket inodes. The request and the receipt use `pm2-predecessor-maintenance/v2`
and `pm2-predecessor-maintenance-receipt/v2`; old requests must be captured again on the live
predecessor with a supported capture, not by changing the discriminator or the digest by hand.

Resource capture admits separate Chromium process groups when their ancestry is proven and
their complete membership is exclusive. The frozen foreign baseline is fixed before the capture retries;
after the stop the whole inherited cgroup v2 subtree admits only the original foreign epochs
and **one exact authenticated fresh successor leader** that PM2 has already started by the same restart.
A new unknown descendant, including a descendant of the successor, gives `cgroup-unknown-member`
and `manual-required`. This conservative restart contract does not replace an ordinary deploy with
a full zero point before the successor starts. The closure is bound to the request digest and the process name
and kept until `restarted`; a repeated run checks it and the absence of the old resources.

A port may belong to a new instance of the same old program. The SDK observes resources,
does not kill a browser on the application's behalf and does not move processes between cgroups. Cgroup migration
and ancestry lost before the capture are not supported; unavailable kernel evidence,
a namespace mismatch and a change of cgroup identity refuse.

`completed` means a successful maintenance restart with a supervisor readback.
The candidate's product readiness is confirmed only by the next ordinary deploy/verify.
A repeated `run` with the same request checks the current epochs, skips confirmed
rows and continues only the unchanged `queued` rows. It does not repeat the restart
of an instance already confirmed.

A crash/timeout after `issued`, an unclear readback, a raw SIGKILL, an inadmissible exit or
a surviving old group gives `manual-required`. An unknown stop is not declared
clean. `inspect` reads the durable boundary and does not pass an old receipt off as a fresh health
check. Recovery requires inspecting the exact captured/current instances;
there is no automatic replay by the old PID and no candidate start here.

## Availability and the subsequent deploy

Maintenance admits interruption. Rows are restarted one after another, dependents stopped
before providers. PM2 brings the retained program up again immediately
after each stop: this is not a barrier at which all rows are stopped at once.
This path must not be used as quiescence for an incompatible database migration.

After `completed` the owner runs the ordinary deploy of the prepared candidate.
Its stop admission still requires the exact live instance, an authenticated
predecessor and a sufficient **observed** window. A longer window does not change the boot,
the code or the environment; an unknown or too short window remains a refusal.
Readiness, database compatibility, stop exit policy and release verification
remain requirements of the ordinary pipeline.
