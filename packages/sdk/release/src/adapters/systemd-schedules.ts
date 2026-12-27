import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { mkdirExactMode } from '../../../src/exact-mode-directory.ts';
import { isMissing } from '../../../src/fs-presence.ts';
import type { ReleaseProcessContext } from '../contract/adapters.ts';
import {
  type SystemdScheduleBinding,
  systemdTimerOf,
} from '../contract/systemd-schedule.ts';
import { revisionBoundSystemdUnitArtifactPath } from '../supervisor/systemd-boot-binding.ts';
import { encodeSystemdAbsolutePath } from '../supervisor/systemd-unit-values.ts';
import { SYSTEMD_BINDING_DIRECTORY_MODE } from './systemd-host-driver.ts';

/**
 * A release's scheduled roles on the host: what an activation installs, arms, runs once and
 * removes, and how a failed activation puts it all back.
 *
 * A scheduled role is two unit files the release carries (`.release/systemd/<role>.service` and
 * `.timer`); the release installs its own bytes, so a rollback brings back the schedule and the
 * code it ran with, whatever DevKit runs the rollback. An activation never stops a run: a run in
 * progress ends on the code it started with, within its own budget, and the next one starts on
 * the release just installed (systemd keeps the running process across `daemon-reload` and a new
 * unit file, and a timer restarted under it does not touch it).
 */

/** What the host does for the schedules: files under its unit root and `systemctl`. */
export interface SystemdScheduleHost {
  /** The installed unit file, or `null` when there is none. */
  readUnit(unit: string): Promise<Uint8Array | null>;
  /** Writes the unit file, or removes it for `null`. */
  writeUnit(unit: string, contents: Uint8Array | null): Promise<void>;
  reload(): Promise<void>;
  /** Whether the unit is enabled (`systemctl is-enabled` answers `enabled`) and active. */
  unitState(unit: string): Promise<{ enabled: boolean; active: boolean }>;
  systemctl(args: readonly string[]): Promise<void>;
  /** Starts a `oneshot` service and waits for it to end; throws, in systemd's words, when it fails. */
  runOnce(unit: string): Promise<void>;
}

/** The record of the scheduled roles this deployment's engine left installed. */
const InstalledSchedulesSchema = z.strictObject({
  schema: z.literal('systemd-schedules/v1'),
  schedules: z.array(
    z.strictObject({ name: z.string().min(1), service: z.string(), timer: z.string() }),
  ),
});
type InstalledSchedules = z.infer<typeof InstalledSchedulesSchema>;

export function installedSchedulesPath(stateRoot: string): string {
  return path.join(stateRoot, 'runtime', 'systemd', 'schedules.json');
}

async function writeInstalled(stateRoot: string, record: InstalledSchedules) {
  const target = installedSchedulesPath(stateRoot);
  await mkdirExactMode(path.dirname(target), {
    mode: SYSTEMD_BINDING_DIRECTORY_MODE,
    recursive: true,
  });
  await writeFileAtomic(target, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

/**
 * Refuses to overwrite a unit file of the same name this deployment did not write: a service this
 * deployment renders writes into its own state (`ReadWritePaths=`), and its timer starts it.
 */
function assertScheduleUnitIsOurs(
  context: ReleaseProcessContext,
  unit: string,
  service: string,
  existing: Uint8Array | null,
): void {
  if (existing === null) return;
  const marker = unit.endsWith('.timer')
    ? `Unit=${service}`
    : `ReadWritePaths=${encodeSystemdAbsolutePath(context.stateRoot, 'ReadWritePaths')}`;
  if (new TextDecoder().decode(existing).split('\n').includes(marker)) return;
  throw new Error(
    `systemd-unit-foreign: ${unit} exists and was not written by this deployment (no ${marker}). Nothing was changed; rename the scheduled role or remove that unit.`,
  );
}

async function readInstalled(stateRoot: string): Promise<InstalledSchedules> {
  try {
    return InstalledSchedulesSchema.parse(
      JSON.parse(await readFile(installedSchedulesPath(stateRoot), 'utf8')),
    );
  } catch (error) {
    if (isMissing(error)) return { schema: 'systemd-schedules/v1', schedules: [] };
    throw new Error(
      `systemd-schedules-record-unreadable: ${installedSchedulesPath(stateRoot)}`,
      { cause: error },
    );
  }
}

interface UnitCheckpoint {
  unit: string;
  previous: Uint8Array | null;
  enabled: boolean;
  active: boolean;
}

/** What an activation changed, so a failed one can put it back. */
export interface SystemdScheduleCheckpoint {
  record: InstalledSchedules;
  units: UnitCheckpoint[];
}

const sameBytes = (left: Uint8Array | null, right: Uint8Array | null) =>
  left !== null && right !== null && Buffer.from(left).equals(Buffer.from(right));

/**
 * Installs the scheduled roles of the release at `context.releaseRoot` and removes those the
 * deployment ran before and this release no longer declares. Returns what it changed, for the
 * activation to put back if a later step fails; when this step fails itself it puts back what it
 * changed before it throws, because its caller never receives the checkpoint.
 *
 * A timer whose units changed is restarted, which arms it with the new schedule; one whose units
 * did not is started, which leaves an armed timer as it is. A role with `verify: 'run-once'`
 * runs once when its units changed, and a run that fails fails the activation.
 */
export async function activateSystemdSchedules(input: {
  context: ReleaseProcessContext;
  schedules: Readonly<Record<string, SystemdScheduleBinding>>;
  host: SystemdScheduleHost;
}): Promise<SystemdScheduleCheckpoint> {
  const record = await readInstalled(input.context.stateRoot);
  const checkpoint: SystemdScheduleCheckpoint = { record, units: [] };
  try {
    await applySchedules(input, checkpoint);
  } catch (error) {
    try {
      await restoreSystemdSchedules({
        stateRoot: input.context.stateRoot,
        checkpoint,
        host: input.host,
      });
    } catch (restoreError) {
      throw new AggregateError(
        [error, restoreError],
        `scheduled-roles-not-restored: the scheduled roles failed to activate and could not be put back: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}`,
      );
    }
    throw error;
  }
  return checkpoint;
}

async function applySchedules(
  input: {
    context: ReleaseProcessContext;
    schedules: Readonly<Record<string, SystemdScheduleBinding>>;
    host: SystemdScheduleHost;
  },
  checkpoint: SystemdScheduleCheckpoint,
): Promise<void> {
  const { context, host } = input;
  const { record } = checkpoint;
  const remember = async (unit: string) => {
    if (checkpoint.units.some((entry) => entry.unit === unit)) return;
    checkpoint.units.push({
      unit,
      previous: await host.readUnit(unit),
      ...(await host.unitState(unit)),
    });
  };
  const desired = Object.entries(input.schedules).sort(([left], [right]) =>
    left.localeCompare(right),
  );
  const changed: { name: string; service: string; timer: string; verify: boolean }[] = [];
  for (const [name, binding] of desired) {
    const timer = systemdTimerOf(binding.unit);
    let differs = false;
    for (const unit of [binding.unit, timer]) {
      const contents = await readFile(
        revisionBoundSystemdUnitArtifactPath(context.releaseRoot, unit),
      );
      await remember(unit);
      const installed = await host.readUnit(unit);
      if (sameBytes(installed, contents)) continue;
      assertScheduleUnitIsOurs(context, unit, binding.unit, installed);
      await host.writeUnit(unit, contents);
      differs = true;
    }
    if (differs)
      changed.push({
        name,
        service: binding.unit,
        timer,
        verify: binding.run.verify === 'run-once',
      });
  }
  const kept = new Set(desired.map(([, binding]) => binding.unit));
  const removed = record.schedules.filter((entry) => !kept.has(entry.service));
  for (const entry of removed) {
    await remember(entry.timer);
    await remember(entry.service);
    /* The role is gone: its timer stops arming it, and a run of it in progress ends now. */
    await host.systemctl(['disable', '--now', '--', entry.timer]);
    await host.systemctl(['stop', '--', entry.service]);
    await host.writeUnit(entry.timer, null);
    await host.writeUnit(entry.service, null);
  }
  if (changed.length > 0 || removed.length > 0) await host.reload();
  for (const [, binding] of desired) {
    const timer = systemdTimerOf(binding.unit);
    const restart = changed.some((entry) => entry.timer === timer);
    await host.systemctl(['enable', '--', timer]);
    await host.systemctl([restart ? 'restart' : 'start', '--', timer]);
  }
  await writeInstalled(context.stateRoot, {
    schema: 'systemd-schedules/v1',
    schedules: desired.map(([name, binding]) => ({
      name,
      service: binding.unit,
      timer: systemdTimerOf(binding.unit),
    })),
  });
  for (const entry of changed.filter((one) => one.verify)) {
    try {
      await host.runOnce(entry.service);
    } catch (error) {
      throw new Error(
        `scheduled-run-failed: ${entry.name} (${entry.service}) ran once as it was installed and failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
}

/** Puts the scheduled roles back as `checkpoint` found them: files, enablement, timers, record. */
export async function restoreSystemdSchedules(input: {
  stateRoot: string;
  checkpoint: SystemdScheduleCheckpoint;
  host: SystemdScheduleHost;
}): Promise<void> {
  const { checkpoint, host } = input;
  /* A timer this activation left installed stops arming its role before its file goes back. */
  for (const entry of checkpoint.units)
    if (entry.unit.endsWith('.timer') && (await host.readUnit(entry.unit)) !== null)
      await host.systemctl(['stop', '--', entry.unit]);
  for (const entry of checkpoint.units) await host.writeUnit(entry.unit, entry.previous);
  await host.reload();
  for (const entry of checkpoint.units) {
    if (entry.previous === null) continue;
    await host.systemctl([entry.enabled ? 'enable' : 'disable', '--', entry.unit]);
    if (entry.unit.endsWith('.timer') && entry.active)
      await host.systemctl(['start', '--', entry.unit]);
  }
  await writeInstalled(input.stateRoot, checkpoint.record);
}

/**
 * The activation's step for the scheduled roles of a supervisor: nothing when it has none and
 * never had any here, otherwise `activateSystemdSchedules` on the driver's host.
 */
export async function activateSupervisorSchedules(
  schedules: Readonly<Record<string, SystemdScheduleBinding>>,
  host: SystemdScheduleHost | undefined,
  context: ReleaseProcessContext,
): Promise<SystemdScheduleCheckpoint | null> {
  if (Object.keys(schedules).length === 0) {
    const installed = await readInstalled(context.stateRoot);
    if (installed.schedules.length === 0) return null;
  }
  if (!host)
    throw new Error(
      'systemd-schedules-unsupported: this systemd driver cannot install scheduled roles',
    );
  return await activateSystemdSchedules({ context, schedules, host });
}
