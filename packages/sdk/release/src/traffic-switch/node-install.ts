import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { sha256Hex } from '../../../src/canonical-json.ts';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { lstatOrNull, orNullWhenAbsent } from '../../../src/fs-presence.ts';
import { NodeSettingsRefusal, readNodeSettings } from '../node/settings/node-settings.ts';
import { trafficSwitchClient } from './client.ts';
import { handOver, TRAFFIC_SWITCH_BUSY_WAIT_MS } from './node-handover.ts';
import {
  renderTrafficSwitchUnits,
  type TrafficSwitchNodeLayout,
  type TrafficSwitchNodePolicy,
} from './node-layout.ts';
import {
  hostTrafficSwitchServiceProbe,
  resetTrafficSwitchRestarts,
  type TrafficSwitchServiceProbe,
} from './node-service-state.ts';
import {
  hostSystemctl,
  hostTrafficSwitchJournal,
  type Systemctl,
  TrafficSwitchInstallRefusal,
  type TrafficSwitchJournal,
} from './node-systemctl.ts';
import {
  awaitAnswer,
  observeTrafficSwitch,
  type PriorFile,
  rollBack,
  stagedAndChecked,
  TRAFFIC_SWITCH_OBSERVATION_MS,
} from './node-update-guard.ts';

/**
 * Installing, updating and removing the node's traffic switch, from the node's declaration and a
 * release asset whose digest the signed release lists.
 *
 * Nothing is written before the asset proves itself: its sha256 is the signed one, it is a 64-bit
 * little-endian ELF executable for this machine's architecture, and, staged beside the binary, it
 * reads the node's state and names its version (`devkit-switch check`). The binary is replaced by
 * one rename, so the running switch keeps the file it started from, and only when the update is
 * about to start it and watch it. A new binary alone is a reload: the running switch hands its
 * sockets to it. New units are a restart. Either way the updated switch is watched for
 * `TRAFFIC_SWITCH_OBSERVATION_MS`, and one that does not take over, does not start or falls inside
 * the window is rolled back: the previous binary and units go back and the update is refused with
 * the reason. One that held has its restart count reset (`node-service-state.ts`), so a fall
 * after the window is a finding of the node's doctor.
 */

/** The architectures a release ships the switch for, in Go's names. */
export type TrafficSwitchArchitecture = 'amd64' | 'arm64';
export const TRAFFIC_SWITCH_ARCHITECTURES: readonly TrafficSwitchArchitecture[] = [
  'amd64',
  'arm64',
];

/** A switch binary from a release, with the digest the signed `SHA256SUMS` gives it. */
export interface TrafficSwitchAsset {
  readonly path: string;
  readonly sha256: string;
  readonly version: string;
}

/** This machine's architecture in the asset's names, or null where no asset is built. */
export function hostTrafficSwitchArchitecture(
  arch: string = process.arch,
): TrafficSwitchArchitecture | null {
  return arch === 'x64' ? 'amd64' : arch === 'arm64' ? 'arm64' : null;
}

/** The release asset name of the switch for one architecture. */
export const trafficSwitchAssetName = (
  version: string,
  arch: TrafficSwitchArchitecture,
): string => `devkit-switch-${version}-linux-${arch}`;

/** The machine an ELF executable is for, read from its header; null when it is no 64-bit LE ELF. */
function elfArchitecture(bytes: Uint8Array): TrafficSwitchArchitecture | 'other' | null {
  if (
    bytes.length < 20 ||
    bytes[0] !== 0x7f ||
    bytes[1] !== 0x45 ||
    bytes[2] !== 0x4c ||
    bytes[3] !== 0x46 ||
    bytes[4] !== 2 ||
    bytes[5] !== 1
  )
    return null;
  const machine = (bytes[18] ?? 0) | ((bytes[19] ?? 0) << 8);
  return machine === 62 ? 'amd64' : machine === 183 ? 'arm64' : 'other';
}

/** The asset's bytes once they are the signed ones and run on this machine; refused otherwise. */
async function verifiedTrafficSwitchAsset(
  asset: TrafficSwitchAsset,
  hostArch: TrafficSwitchArchitecture | null = hostTrafficSwitchArchitecture(),
): Promise<Uint8Array> {
  const bytes = new Uint8Array(await readFile(asset.path));
  const actual = sha256Hex(bytes);
  if (actual !== asset.sha256)
    throw new TrafficSwitchInstallRefusal(
      'traffic-switch-asset-digest-mismatch',
      `${path.basename(asset.path)} has sha256 ${actual}, and the signed release lists ${asset.sha256}`,
      'Nothing was installed; take the asset from the signed release again',
    );
  const arch = elfArchitecture(bytes);
  if (arch === null)
    throw new TrafficSwitchInstallRefusal(
      'traffic-switch-asset-not-an-executable',
      `${path.basename(asset.path)} is not a 64-bit little-endian ELF executable`,
      'Nothing was installed; the switch ships for Linux only',
    );
  if (arch !== hostArch)
    throw new TrafficSwitchInstallRefusal(
      'traffic-switch-asset-foreign-architecture',
      `${path.basename(asset.path)} is built for ${arch}, and this machine is ${hostArch ?? process.arch}`,
      'Nothing was installed; take the asset named for this architecture',
    );
  return bytes;
}

/** What the node says about its switch, or null when it runs none. */
export function readTrafficSwitchNodePolicy(
  settingsDirectory: string,
): TrafficSwitchNodePolicy | null {
  try {
    return (
      readNodeSettings(settingsDirectory, (settings) => settings['traffic-switch']) ??
      null
    );
  } catch (error) {
    if (!(error instanceof NodeSettingsRefusal)) throw error;
    throw new TrafficSwitchInstallRefusal(
      'traffic-switch-policy-unreadable',
      error.message,
      'Correct the setting traffic-switch, or reset it to run no switch on this node',
    );
  }
}

/** The address of the node's switch for a port plan; a node without one, or one that cannot say, has none. */
export function trafficSwitchListenOf(settingsDirectory: string): string | null {
  try {
    return readTrafficSwitchNodePolicy(settingsDirectory)?.listen ?? null;
  } catch {
    // tolerates: the switch is optional, and whatever starts it refuses an unreadable setting by name.
    return null;
  }
}

type TrafficSwitchApplyAction =
  'absent' | 'removed' | 'installed' | 'updated' | 'unchanged' | 'kept-without-asset';

export interface TrafficSwitchApplyOutcome {
  readonly action: TrafficSwitchApplyAction;
  /** The version the running switch reports; null when none runs. */
  readonly version: string | null;
  /** What an update that held could not do after it held; absent when it did everything. */
  readonly note?: string;
}

/** One-line summary of what applying the traffic switch did. */
export function formatTrafficSwitchOutcome(outcome: TrafficSwitchApplyOutcome): string {
  return `traffic-switch: ${outcome.action}${outcome.version ? ` ${outcome.version}` : ''}${outcome.note ? ` (${outcome.note})` : ''}`;
}

/** Write `bytes` at `file` by one rename unless it already holds them; whether it wrote. */
async function replaceWhenDifferent(
  file: string,
  bytes: Uint8Array | string,
  mode: number,
): Promise<boolean> {
  /* A file not there yet differs from anything; one that cannot be read stops the update. */
  const current = await orNullWhenAbsent(() => readFile(file));
  if (current?.equals(Buffer.from(bytes))) return false;
  await mkdirExactMode(path.dirname(file), { recursive: true, mode: 0o755 });
  await writeFileAtomic(file, bytes, { mode });
  return true;
}

/** Stop and remove the units and the binary; the state directory stays with systemd. */
async function removeTrafficSwitchNode(
  layout: TrafficSwitchNodeLayout,
  systemctl: Systemctl = hostSystemctl,
): Promise<boolean> {
  const unitFiles = [
    layout.socketUnitFile,
    layout.controlSocketUnitFile,
    layout.serviceUnitFile,
  ];
  const present = await Promise.all(
    [...unitFiles, layout.binary].map(async (file) => (await lstatOrNull(file)) !== null),
  );
  if (!present.some(Boolean)) return false;
  const units = [
    `${layout.unit}.service`,
    `${layout.unit}.socket`,
    `${layout.unit}-control.socket`,
  ];
  if (present.slice(0, unitFiles.length).some(Boolean))
    await systemctl(['disable', '--now', ...units]);
  for (const file of unitFiles) await rm(file, { force: true });
  await systemctl(['daemon-reload']);
  // tolerates: units that never failed, which reset-failed reports as unknown; the units are gone either way.
  await systemctl(['reset-failed', ...units]).catch(() => undefined);
  await rm(layout.binary, { force: true });
  return true;
}

/** The version the running switch answers with before the update, or null. */
async function runningVersion(layout: TrafficSwitchNodeLayout): Promise<string | null> {
  const client = trafficSwitchClient({
    socketPath: layout.controlSocket,
    statusTimeoutMs: 2_000,
  });
  // tolerates: a switch that does not answer, which has no version to return to.
  return await client.status().then(
    (status) => status.version,
    () => null,
  );
}

interface UnitPlan {
  readonly unit: string;
  readonly prior: PriorFile;
  readonly text: string;
}

async function unitPlans(
  layout: TrafficSwitchNodeLayout,
  policy: TrafficSwitchNodePolicy,
): Promise<UnitPlan[]> {
  return await Promise.all(
    renderTrafficSwitchUnits(layout, policy).map(async ({ unit, file, text }) => ({
      unit,
      text,
      prior: { file, bytes: await priorUnit(file), mode: 0o644 },
    })),
  );
}

/**
 * A unit as it is before the update. One not written yet is put back as absent; one that cannot be
 * read stops the update before anything is written, since a rollback would otherwise remove a unit
 * it never read.
 */
async function priorUnit(file: string): Promise<Buffer | null> {
  try {
    return await orNullWhenAbsent(() => readFile(file));
  } catch (error) {
    throw new TrafficSwitchInstallRefusal(
      'traffic-switch-unit-unreadable',
      `${file} cannot be read (${error instanceof Error ? error.message : String(error)}), and nothing was changed`,
      `Make ${file} a readable unit file again, or remove it to have the update write it`,
    );
  }
}

/**
 * Bring the node to its declaration: no declaration removes the switch; a declaration installs
 * or updates it from `asset`, or keeps what is installed when this update carries no asset.
 */
export async function applyTrafficSwitchNode(input: {
  layout: TrafficSwitchNodeLayout;
  asset: TrafficSwitchAsset | null;
  systemctl?: Systemctl;
  hostArch?: TrafficSwitchArchitecture | null;
  answerTimeoutMs?: number;
  probe?: TrafficSwitchServiceProbe;
  /** How long an updated switch is watched; `TRAFFIC_SWITCH_OBSERVATION_MS` unless named. */
  observeMs?: number;
  /** Where a refused handover's reason is read; the host's journal unless named. */
  journal?: TrafficSwitchJournal;
  /** How long a busy switch is asked again; `TRAFFIC_SWITCH_BUSY_WAIT_MS` unless named. */
  busyWaitMs?: number;
}): Promise<TrafficSwitchApplyOutcome> {
  const { layout } = input;
  const systemctl = input.systemctl ?? hostSystemctl;
  const policy = readTrafficSwitchNodePolicy(layout.settingsDirectory);
  if (policy === null)
    return {
      action: (await removeTrafficSwitchNode(layout, systemctl)) ? 'removed' : 'absent',
      version: null,
    };
  /*
   * Read independent pre-stage inputs concurrently, preserving unit-readability refusal precedence:
   * an unreadable unit stops the update by name before any asset or binary error surfaces.
   */
  const runningVersionPromise = runningVersion(layout);
  const [unitPlansOutcome, assetOutcome, previousBinaryOutcome] =
    await Promise.allSettled([
      unitPlans(layout, policy),
      input.asset === null
        ? Promise.resolve(null)
        : verifiedTrafficSwitchAsset(input.asset, input.hostArch),
      orNullWhenAbsent(() => readFile(layout.binary)),
    ]);
  if (unitPlansOutcome.status === 'rejected') throw unitPlansOutcome.reason;
  if (assetOutcome.status === 'rejected') throw assetOutcome.reason;
  if (previousBinaryOutcome.status === 'rejected') throw previousBinaryOutcome.reason;
  const allPlans = unitPlansOutcome.value;
  const bytes = assetOutcome.value;
  const previousBinary = previousBinaryOutcome.value;
  const installed = previousBinary !== null;
  const plans = allPlans.filter(
    (plan) => !(plan.prior.bytes?.equals(Buffer.from(plan.text)) ?? false),
  );
  if (bytes === null && !installed)
    throw new TrafficSwitchInstallRefusal(
      'traffic-switch-asset-missing',
      'the setting traffic-switch asks for the switch, and this update carries no switch asset for the machine',
      'Update from a signed GitHub release, which carries the asset for linux-amd64 and linux-arm64',
    );
  const firstInstall =
    allPlans.find((plan) => plan.prior.file === layout.serviceUnitFile)?.prior.bytes ===
    null;
  const binaryChanged =
    bytes !== null && !(previousBinary?.equals(Buffer.from(bytes)) ?? false);
  /* The new binary, once it judged itself against the node's state; null when the binary stays. */
  let next: Uint8Array | null = null;
  let stagedPath: string | null = null;
  if (binaryChanged && input.asset !== null) {
    stagedPath = await stagedAndChecked(layout, bytes, input.asset.version);
    next = bytes;
  }
  try {
    const previousVersion = firstInstall ? null : await runningVersionPromise;
    const prior: PriorFile[] = [
      ...(next === null
        ? []
        : [{ file: layout.binary, bytes: previousBinary, mode: 0o755 }]),
      ...plans.map((plan) => plan.prior),
    ];
    const service = `${layout.unit}.service`;
    const unitsChanged = plans.length > 0;
    const all = [`${layout.unit}.socket`, `${layout.unit}-control.socket`, service];
    const probe = input.probe ?? hostTrafficSwitchServiceProbe();
    const answer = () =>
      awaitAnswer(layout, input.asset?.version ?? null, input.answerTimeoutMs ?? 30_000);
    /* What this update has changed so far, so a failure takes back that and nothing else. */
    const changed: { files: PriorFile[]; restarted: boolean } = {
      files: [],
      restarted: false,
    };
    const writeUnits = async () => {
      for (const plan of plans)
        if (await replaceWhenDifferent(plan.prior.file, plan.text, 0o644))
          changed.files.push(plan.prior);
      const binaryPrior = prior.find((one) => one.file === layout.binary);
      if (next !== null && unitsChanged && binaryPrior)
        if (await replaceWhenDifferent(layout.binary, next, 0o755))
          changed.files.push(binaryPrior);
      if (unitsChanged) {
        await systemctl(['daemon-reload']);
        await systemctl(['enable', ...all]);
      }
    };
    if (firstInstall || (!unitsChanged && next === null)) {
      await writeUnits();
      await systemctl(['start', ...all]);
      const version = await answer();
      return {
        action: firstInstall
          ? 'installed'
          : input.asset === null
            ? 'kept-without-asset'
            : 'unchanged',
        version,
      };
    }
    /* A changed socket is rebound; the service restarts for new units or hands over for a new binary. */
    const rebound = plans.map((plan) => plan.unit).filter((unit) => unit !== service);
    let answered = false;
    let why: string;
    try {
      await writeUnits();
      if (unitsChanged) {
        changed.restarted = true;
        if (rebound.length > 0) await systemctl(['restart', ...rebound]);
        await systemctl(['restart', service]);
      } else if (next !== null) {
        /* From the reload on the new binary may be running: a failure past it is rolled back. */
        const binaryPrior = prior.find((one) => one.file === layout.binary);
        if (binaryPrior) changed.files.push(binaryPrior);
        changed.restarted = true;
        await handOver({
          layout,
          systemctl,
          bytes: next,
          previousBinary,
          journal: input.journal ?? hostTrafficSwitchJournal(),
          busyWaitMs: input.busyWaitMs ?? TRAFFIC_SWITCH_BUSY_WAIT_MS,
          stagedPath,
        });
      }
      const version = await answer();
      answered = true;
      const watched = await observeTrafficSwitch({
        layout,
        version,
        windowMs: input.observeMs ?? TRAFFIC_SWITCH_OBSERVATION_MS,
        probe,
      });
      if (watched.held) {
        const unreset =
          watched.restarts === 0
            ? null
            : await resetTrafficSwitchRestarts(systemctl, service);
        return {
          action: 'updated',
          version,
          ...(unreset === null
            ? {}
            : {
                note: `its restart count still holds the previous binary's (${unreset.message})`,
              }),
        };
      }
      why = watched.detail;
    } catch (error) {
      const refusal = error instanceof TrafficSwitchInstallRefusal ? error : null;
      /* The reload was refused and the running switch serves on; its binary is already back. */
      if (
        refusal?.code === 'traffic-switch-handover-failed' ||
        refusal?.code === 'traffic-switch-busy' ||
        refusal?.code === 'traffic-switch-unchanged'
      )
        throw error;
      if (refusal === null || !changed.restarted) {
        /*
         * A failure before the switch was restarted or reloaded, whether systemctl refused (a
         * `daemon-reload` or `enable` that exited non-zero) or something else did (a file system that
         * stopped writing): the running switch never stopped serving, so what was written is put
         * back and nothing is restarted, and the update is refused as unchanged. Nothing written is
         * said as such. An error that is not a refusal after the restart is rolled back the same way
         * with the previous switch restarted (`restart: changed.restarted`), and is thrown as it was.
         */
        const cause = error instanceof Error ? error.message : String(error);
        const serving = `the running switch was not restarted and keeps serving as ${previousVersion ?? 'before'}`;
        if (changed.files.length === 0 && !changed.restarted && !answered)
          throw new TrafficSwitchInstallRefusal(
            'traffic-switch-unchanged',
            `nothing was changed: ${serving}, because the update stopped before it wrote anything (${cause})`,
            'Correct the cause and update again',
          );
        await rollBack({
          layout,
          systemctl,
          prior: changed.files,
          rebound,
          unitsChanged: changed.files.some((one) => one.file !== layout.binary),
          restart: changed.restarted,
          previousVersion,
          answerTimeoutMs: input.answerTimeoutMs,
          why: cause,
        });
        if (refusal === null) throw error;
        throw new TrafficSwitchInstallRefusal(
          'traffic-switch-unchanged',
          `the update stopped before the switch was restarted (${cause}): the previous binary and units are back, and ${serving}`,
          'Correct the cause and update again',
        );
      }
      why = refusal.message;
    }
    await rollBack({
      layout,
      systemctl,
      prior,
      rebound,
      unitsChanged,
      previousVersion,
      answerTimeoutMs: input.answerTimeoutMs,
      why,
    });
    throw new TrafficSwitchInstallRefusal(
      unitsChanged && !answered
        ? 'traffic-switch-restart-failed'
        : 'traffic-switch-unstable',
      `the updated switch did not hold, and the previous binary and units are back, answering as ${previousVersion ?? 'before'} (${why})`,
      `Read journalctl -u ${service} for why the new switch fell`,
    );
  } finally {
    if (stagedPath !== null) await rm(stagedPath, { force: true });
  }
}
