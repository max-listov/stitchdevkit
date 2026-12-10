import { rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { commandText, runFiniteCommand } from '../../../src/command.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { trafficSwitchClient } from './client.ts';
import { TrafficSwitchCheckResultSchema } from './contract.ts';
import type { TrafficSwitchNodeLayout } from './node-layout.ts';
import type { TrafficSwitchServiceProbe } from './node-service-state.ts';
import { type Systemctl, TrafficSwitchInstallRefusal } from './node-systemctl.ts';

/**
 * What stands between a new switch binary and the node's traffic: the binary judges itself
 * against the node's state before it is given the port, and once it serves it is watched for a
 * declared window. A binary that fails either is not left behind: the previous binary and units go
 * back, and the update is refused with the reason.
 */

/**
 * How long an updated switch must stay the service's one running main process and keep answering
 * before the update is called done. A switch that falls inside it is rolled back. Measured on a
 * loaded node: the switch answers within 0.1 s of a restart and systemd restarts a fallen one
 * after `RestartSec=1`, so a fall is seen within about 1.5 s of it.
 */
export const TRAFFIC_SWITCH_OBSERVATION_MS = 5_000;

/** Wait until the switch answers `status` with `version` (any version when null). */
export async function awaitAnswer(
  layout: TrafficSwitchNodeLayout,
  version: string | null,
  timeoutMs: number,
): Promise<string> {
  const client = trafficSwitchClient({
    socketPath: layout.controlSocket,
    statusTimeoutMs: 2_000,
  });
  const deadline = Date.now() + timeoutMs;
  let last = 'no answer yet';
  for (;;) {
    try {
      const status = await client.status();
      if (version === null || status.version === version) return status.version;
      last = `it reports version ${status.version}`;
    } catch (error) {
      last = error instanceof Error ? error.message : String(error);
    }
    if (Date.now() >= deadline)
      throw new TrafficSwitchInstallRefusal(
        'traffic-switch-not-answering',
        `${layout.controlSocket} did not report ${version ?? 'a status'} within ${timeoutMs} ms (${last})`,
        `Read journalctl -u ${layout.unit}.service`,
      );
    // sleeps: the interval between two status reads while systemd starts the service.
    await Bun.sleep(100);
  }
}

/** A new binary's own word about itself: its version, and whether the node's state is readable. */
async function selfCheckTrafficSwitch(
  binary: string,
  layout: TrafficSwitchNodeLayout,
  version: string,
): Promise<string | null> {
  const outcome = await runFiniteCommand({
    argv: [binary, 'check', '--state', layout.stateFile],
    cwd: '/',
    environment: { declared: { PATH: '/usr/bin:/bin' } },
    descendants: 'terminate-after-leader',
    output: { capture: { maxBytes: 64 * 1024 } },
    timeoutMs: 30_000,
  });
  const stderr = commandText(outcome, 'stderr', { trim: true });
  if (outcome.exitCode !== 0)
    return `${path.basename(binary)} check exited ${outcome.exitCode ?? outcome.signal ?? 'without a code'}${stderr ? `: ${stderr}` : ''}`;
  let answer: unknown;
  try {
    answer = JSON.parse(commandText(outcome, 'stdout', { trim: true }));
  } catch {
    return `${path.basename(binary)} check printed no check result`;
  }
  const parsed = TrafficSwitchCheckResultSchema.safeParse(answer);
  if (!parsed.success) return `${path.basename(binary)} check printed no check result`;
  if (parsed.data.version !== version)
    return `${path.basename(binary)} reports version ${parsed.data.version}, and the release names ${version}`;
  return null;
}

/** What the watch of an updated switch saw: it held, with the restarts systemd counted, or it fell. */
export type TrafficSwitchObservation =
  | { readonly held: true; readonly restarts: number }
  | { readonly held: false; readonly detail: string };

const fell = (detail: string): TrafficSwitchObservation => ({ held: false, detail });

/**
 * Watch the updated switch for `windowMs`: the same main process, active, never restarted, and
 * answering `status` with `version`.
 */
export async function observeTrafficSwitch(input: {
  layout: TrafficSwitchNodeLayout;
  version: string;
  windowMs: number;
  probe: TrafficSwitchServiceProbe;
}): Promise<TrafficSwitchObservation> {
  const service = `${input.layout.unit}.service`;
  const client = trafficSwitchClient({
    socketPath: input.layout.controlSocket,
    statusTimeoutMs: 1_000,
  });
  const base = await input.probe(service);
  const started = performance.now();
  let now = base;
  for (let first = true; ; first = false) {
    if (!first) now = await input.probe(service);
    const after = Math.round(performance.now() - started);
    if (now.activeState !== 'active')
      return fell(`${service} became ${now.activeState} ${after} ms after it answered`);
    if (now.restarts !== base.restarts || now.mainPid !== base.mainPid)
      return fell(
        `${service} was restarted ${after} ms after it answered (main process ${base.mainPid} → ${now.mainPid}, restarts ${base.restarts} → ${now.restarts})`,
      );
    try {
      const status = await client.status();
      if (status.version !== input.version)
        return fell(
          `${service} answered as version ${status.version} ${after} ms after it answered as ${input.version}`,
        );
    } catch (error) {
      return fell(
        `${service} stopped answering ${after} ms after it answered (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    if (after >= input.windowMs) return { held: true, restarts: now.restarts };
    const remaining = Math.max(1, input.windowMs - after);
    // sleeps: the interval between two looks at the service during its observation window.
    await Bun.sleep(Math.min(200, remaining));
  }
}

/** A file as it was before the update: its bytes, or absent. */
export interface PriorFile {
  readonly file: string;
  readonly bytes: Buffer | null;
  readonly mode: number;
}

/** Put the files back as they were before the update: the bytes they had, or none. */
export async function restorePriorFiles(files: readonly PriorFile[]): Promise<void> {
  for (const prior of files)
    if (prior.bytes === null) await rm(prior.file, { force: true });
    else await writeFileAtomic(prior.file, prior.bytes, { mode: prior.mode });
}

/**
 * Stage the new binary beside the installed one and let it judge itself against the node's state.
 * A binary that refuses itself is removed at once, leaving nothing else touched; one that passes
 * stays at the returned `.next` path for the caller to promote into place and remove in `finally`.
 */
export async function stagedAndChecked(
  layout: TrafficSwitchNodeLayout,
  bytes: Uint8Array,
  version: string,
): Promise<string> {
  const staged = `${layout.binary}.next`;
  await mkdirExactMode(path.dirname(staged), { recursive: true, mode: 0o755 });
  await writeFileAtomic(staged, bytes, { mode: 0o755, durability: 'none' });
  let refused: string | null;
  try {
    refused = await selfCheckTrafficSwitch(staged, layout, version);
  } catch (error) {
    await rm(staged, { force: true });
    throw error;
  }
  if (refused === null) return staged;
  await rm(staged, { force: true });
  throw new TrafficSwitchInstallRefusal(
    'traffic-switch-self-check-failed',
    `the new switch refused itself before it was given the port, and nothing was changed (${refused})`,
    `Take the asset from the signed release again. A state of a newer schema needs the release that reads it first; a state no release reads (the detail says why) is set aside by starting the switch installed now (systemctl start ${layout.unit}.service), which records it and answers 503 until DevKit replaces the whole state, and the update then passes`,
  );
}

/** Put the previous binary and units back and start what ran before, or say that this failed too. */
export async function rollBack(input: {
  layout: TrafficSwitchNodeLayout;
  systemctl: Systemctl;
  prior: readonly PriorFile[];
  rebound: readonly string[];
  unitsChanged: boolean;
  /** Whether the update restarted or reloaded anything; false leaves the running switch alone. */
  restart?: boolean;
  previousVersion: string | null;
  answerTimeoutMs: number | undefined;
  why: string;
}): Promise<void> {
  const service = `${input.layout.unit}.service`;
  try {
    await restorePriorFiles(input.prior);
    if (input.unitsChanged) await input.systemctl(['daemon-reload']);
    if (input.restart === false) return;
    if (input.rebound.length > 0) await input.systemctl(['restart', ...input.rebound]);
    await input.systemctl(['restart', service]);
    await awaitAnswer(
      input.layout,
      input.previousVersion,
      input.answerTimeoutMs ?? 30_000,
    );
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    /* Nothing was restarted: the running switch serves on, and only the files systemd reads differ. */
    if (input.restart === false)
      throw new TrafficSwitchInstallRefusal(
        'traffic-switch-rollback-incomplete',
        `the update stopped before the switch was restarted (${input.why}), and putting its previous files back failed: ${cause}. The running switch was not restarted and keeps serving as ${input.previousVersion ?? 'before'}`,
        `Run systemctl daemon-reload once systemd answers, check the units of ${service} against the release, and update again; the running switch is not affected until it restarts`,
      );
    throw new TrafficSwitchInstallRefusal(
      'traffic-switch-rollback-failed',
      `the updated switch did not hold (${input.why}), and putting the previous one back failed too: ${cause}`,
      `The node may serve no traffic: read journalctl -u ${service} and install the previous release`,
    );
  }
}
