import { createHash } from 'node:crypto';
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  unlink,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from './run-process.ts';
import { processExists } from './temp-root.ts';

/*
 * Units a native test installs into the host's systemd. A test removes them in its `finally`;
 * a run killed before it gets there used to leave them in `/etc/systemd/system`, enabled and with
 * `Restart=always`, to start again at the next boot. So each unit is recorded with the process
 * that installs it before it is installed, the way `temporaryRoots().under` records a directory,
 * and the first test of a later process that installs units removes the ones whose process is gone.
 */

/** Only these names are ever stopped or removed: the prefix every probe of this repository takes. */
const PROBE_UNIT = /^devkit-probe-[a-z0-9-]+\.(?:service|slice|timer|socket)$/;

/** Concurrent native runs create and remove only the units our probe cleanup accepts. */
export function hostUnitsOutsideProbes(entries: readonly string[]): string[] {
  return entries.filter((entry) => !PROBE_UNIT.test(entry)).sort();
}

const UNIT_RECORDS = path.join(
  '/tmp',
  `.devkit-probe-units-${process.getuid?.() ?? 'user'}`,
);

/** Where units are installed, and how `systemctl` is asked: the host's, unless a test of the sweep says. */
export interface ProbeUnitHost {
  unitDir: string;
  runtimeDir?: string;
  transientDir?: string;
  recordsDir: string;
  systemctl: (args: readonly string[]) => Promise<{ exitCode: number; stderr: string }>;
  /**
   * Where the journal namespace of a managed unit lives: the directory of journald's drop-ins
   * (`journald@<namespace>.conf.d`) and the namespace's persistent journal. Absent, a removal
   * leaves journals alone.
   */
  journal?: {
    systemdRoot: string;
    journalDirectory: (namespace: string) => Promise<string>;
  };
  /** Where systemd keeps a `Persistent=` timer's last trigger (`stamp-<timer>`); absent, left alone. */
  timerStampDir?: string;
}

const hostSystemd: ProbeUnitHost = {
  unitDir: '/etc/systemd/system',
  runtimeDir: '/run/systemd/system',
  transientDir: '/run/systemd/transient',
  recordsDir: UNIT_RECORDS,
  timerStampDir: '/var/lib/systemd/timers',
  journal: {
    systemdRoot: '/etc/systemd',
    /* journald writes a namespace's journal beside the host's: `<machine-id>.<namespace>`. */
    journalDirectory: async (namespace) =>
      path.join(
        '/var/log/journal',
        `${(await readFile('/etc/machine-id', 'utf8')).trim()}.${namespace}`,
      ),
  },
  systemctl: async (args) => {
    const outcome = await runProcess(['systemctl', ...args], '/');
    return { exitCode: outcome.exitCode, stderr: outcome.stderr };
  },
};

function assertProbeUnit(unit: string): void {
  if (!PROBE_UNIT.test(unit))
    throw new Error(`not a probe unit, refused: ${JSON.stringify(unit)}`);
}

/**
 * The journal namespace the managed preset gives a unit (`LogNamespace=`): `devkit-` and the first
 * 24 hex digits of the unit name's SHA-256 — the product's `managedLogNamespace`. A package test
 * holds the two equal, since this module also runs where the package source is not.
 */
export function probeLogNamespace(unit: string): string {
  return `devkit-${createHash('sha256').update(unit).digest('hex').slice(0, 24)}`;
}

/**
 * What a managed probe unit leaves outside its unit file: journald's instance for its namespace
 * (the service and its two sockets), the namespace's drop-in and its persistent journal. Only the
 * namespace of a probe unit is touched, and only when something of it exists.
 */
async function removeProbeJournal(
  unit: string,
  host: ProbeUnitHost,
  step: (args: readonly string[]) => Promise<void>,
): Promise<void> {
  if (!host.journal || !unit.endsWith('.service')) return;
  const namespace = probeLogNamespace(unit);
  const dropIn = path.join(host.journal.systemdRoot, `journald@${namespace}.conf.d`);
  const journal = await host.journal.journalDirectory(namespace);
  const present = await Promise.all(
    [dropIn, journal].map((target) =>
      lstat(target).then(
        () => true,
        () => false,
      ),
    ),
  );
  if (!present.includes(true)) return;
  /*
   * The sync instance stops with `journalctl --sync`, which asks the namespace's socket: stopped beside
   * the sockets it starts one again and systemd cancels their stop. So it stops first, and alone.
   */
  await step(['stop', '--', `systemd-journald-sync@${namespace}.service`]);
  await step([
    'stop',
    '--',
    `systemd-journald@${namespace}.socket`,
    `systemd-journald-varlink@${namespace}.socket`,
    `systemd-journald@${namespace}.service`,
  ]);
  await rm(dropIn, { recursive: true, force: true });
  await rm(journal, { recursive: true, force: true });
  /* journald's sync instance fails once its namespace is gone, and would stay listed as failed. */
  await host.systemctl([
    'reset-failed',
    '--',
    `systemd-journald-sync@${namespace}.service`,
  ]);
}

async function unlinkIfPresent(file: string): Promise<void> {
  try {
    await unlink(file);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
  }
}

/**
 * Stops, disables and removes `units`, reloads systemd and forgets their failed state.
 * Keep the records and fragments on a failed stop so the next run can retry it.
 */
export async function removeProbeUnits(
  units: readonly string[],
  host: ProbeUnitHost = hostSystemd,
): Promise<void> {
  for (const unit of units) assertProbeUnit(unit);
  const failures: string[] = [];
  const step = async (args: readonly string[], tolerated = false) => {
    const outcome = await host.systemctl(args);
    if (outcome.exitCode !== 0 && !tolerated)
      failures.push(`systemctl ${args.join(' ')}: ${outcome.stderr || outcome.exitCode}`);
  };
  const files: string[] = [];
  const installed: string[] = [];
  const active: string[] = [];
  for (const unit of units) {
    const before = files.length;
    for (const dir of [host.unitDir, host.runtimeDir]) {
      if (!dir) continue;
      const file = path.join(dir, unit);
      if (await Bun.file(file).exists()) files.push(file);
    }
    // Enabling a runtime unit may leave both its persistent link and its runtime file.
    if (files.length > before) {
      if (!unit.endsWith('.slice')) installed.push(unit);
      active.push(unit);
      continue;
    }
    // systemd owns a transient fragment and removes it when the unit stops.
    if (
      host.transientDir &&
      (await Bun.file(path.join(host.transientDir, unit)).exists())
    )
      active.push(unit);
  }
  // Stop triggers first to prevent a timer or socket from restarting its service.
  const trigger = (unit: string) => unit.endsWith('.timer') || unit.endsWith('.socket');
  for (const group of [active.filter(trigger), active.filter((unit) => !trigger(unit))])
    if (group.length > 0) await step(['stop', '--', ...group]);
  // One reload after all fragments and drop-ins are gone, including multi-role stands.
  if (installed.length > 0) await step(['disable', '--no-reload', '--', ...installed]);
  if (failures.length > 0) throw new Error(failures.join('\n'));
  for (const file of files) await unlinkIfPresent(file);
  /* A unit file already gone may have left its journal behind: it is looked for regardless. */
  for (const unit of units) await removeProbeJournal(unit, host, step);
  /* A drop-in a test bound to a unit (a node's event capture) goes with it. */
  for (const unit of units)
    await rm(path.join(host.unitDir, `${unit}.d`), { recursive: true, force: true });
  /* A calendar timer with `Persistent=` leaves its last trigger behind, which outlives the unit. */
  const { timerStampDir } = host;
  if (timerStampDir !== undefined)
    for (const unit of units.filter((name) => name.endsWith('.timer')))
      await rm(path.join(timerStampDir, `stamp-${unit}`), { force: true });
  if (files.length > 0 || active.length !== units.length) await step(['daemon-reload']);
  /* A unit that never failed, or is already unloaded, answers non-zero here: that is the goal. */
  if (units.length > 0) await step(['reset-failed', '--', ...units], true);
  if (failures.length > 0) throw new Error(failures.join('\n'));
  for (const unit of units) await unlinkIfPresent(path.join(host.recordsDir, unit));
}

/** A record a sweep took for itself: `<unit>.claim-<pid of the sweeper>`. */
const CLAIM = /^(.+)\.claim-(\d+)$/;

/**
 * Takes the record `name` for this process alone by renaming it to its claim. The workers of one
 * run sweep at the same moment, and a rename succeeds for exactly one of them: the others find
 * the name gone and leave the unit to its taker, instead of stopping and unlinking it twice.
 */
async function claimRecord(
  recordsDir: string,
  name: string,
  unit: string,
): Promise<boolean> {
  try {
    await rename(
      path.join(recordsDir, name),
      path.join(recordsDir, `${unit}.claim-${process.pid}`),
    );
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT')
      return false;
    throw error;
  }
}

/** The process a record names: the installer inside a record, the sweeper in a claim's name. */
async function recordOwner(
  recordsDir: string,
  name: string,
): Promise<{ unit: string; owner: number } | null> {
  const claim = CLAIM.exec(name);
  if (claim?.[1] && PROBE_UNIT.test(claim[1]))
    return { unit: claim[1], owner: Number(claim[2]) };
  if (!PROBE_UNIT.test(name)) return null;
  try {
    const owner = Number((await readFile(path.join(recordsDir, name), 'utf8')).trim());
    return { unit: name, owner };
  } catch (error) {
    /* Another sweeper took the record between the listing and this read. */
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Removes the recorded units of processes that are gone. A unit whose process is alive, or whose
 * id now names another process, stays: that is the direction that loses nothing. An orphan is
 * claimed before it is touched, so sweepers running side by side each remove their own; a claim
 * whose sweeper died is an orphan again.
 */
export async function sweepProbeUnitsOfDeadRuns(
  alive: (pid: number) => boolean = processExists,
  host: ProbeUnitHost = hostSystemd,
): Promise<string[]> {
  let names: string[];
  try {
    await lstat(host.recordsDir);
    await ownRecordsDirectory(host.recordsDir);
    names = await readdir(host.recordsDir);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
    throw error;
  }
  const orphaned: string[] = [];
  for (const name of names) {
    const record = await recordOwner(host.recordsDir, name);
    if (record === null) continue;
    const { unit, owner } = record;
    if (
      owner === process.pid ||
      (Number.isSafeInteger(owner) && owner > 0 && alive(owner))
    )
      continue;
    if (await claimRecord(host.recordsDir, name, unit)) orphaned.push(unit);
  }
  if (orphaned.length === 0) return orphaned;
  await removeProbeUnits(orphaned, host);
  for (const unit of orphaned)
    await unlinkIfPresent(path.join(host.recordsDir, `${unit}.claim-${process.pid}`));
  return orphaned;
}

let sweptOnce: Promise<string[]> | null = null;

/**
 * Records `units` as this process's before the test installs them, after removing what killed
 * runs left behind. Call it before the first `systemctl` that could make the unit exist.
 */
export async function adoptProbeUnits(
  units: readonly string[],
  host: ProbeUnitHost = hostSystemd,
): Promise<void> {
  for (const unit of units) assertProbeUnit(unit);
  if (host === hostSystemd) {
    sweptOnce ??= sweepProbeUnitsOfDeadRuns().then((removed) => {
      if (removed.length > 0)
        console.log(`→ removed probe units left by dead runs: ${removed.join(', ')}`);
      return removed;
    });
    await sweptOnce;
  } else {
    await sweepProbeUnitsOfDeadRuns(processExists, host);
  }
  await ownRecordsDirectory(host.recordsDir);
  for (const unit of units) await writeRecord(host.recordsDir, unit);
}

/**
 * The records directory, made if missing and refused unless it is this process's account's own
 * directory that nobody else may write: a directory another account made at the fixed path could
 * otherwise feed this run records that name units for it to stop.
 */
async function ownRecordsDirectory(recordsDir: string): Promise<void> {
  await mkdir(recordsDir, { recursive: true, mode: 0o700 });
  const found = await lstat(recordsDir);
  const uid = process.getuid?.();
  if (
    !found.isDirectory() ||
    (uid !== undefined && found.uid !== uid) ||
    (found.mode & 0o022) !== 0
  )
    throw new Error(
      `probe unit records refused: ${recordsDir} is not a directory of uid ${uid} that only it writes`,
    );
}

/**
 * Writes a record whole: to a name no sweep reads, then renamed over the record. A sweep of a
 * parallel run that read a record half written would read no process in it, count the unit as
 * orphaned and forget the record of a run that is alive.
 */
async function writeRecord(recordsDir: string, unit: string): Promise<void> {
  const partial = path.join(recordsDir, `.${unit}.${process.pid}.partial`);
  await writeFile(partial, `${process.pid}\n`);
  await rename(partial, path.join(recordsDir, unit));
}
