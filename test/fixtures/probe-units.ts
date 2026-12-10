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
const PROBE_UNIT = /^devkit-probe-[a-z0-9-]+\.(service|slice|timer)$/;

const UNIT_RECORDS = path.join(
  '/tmp',
  `.devkit-probe-units-${process.getuid?.() ?? 'user'}`,
);

/** Where units are installed, and how `systemctl` is asked: the host's, unless a test of the sweep says. */
export interface ProbeUnitHost {
  unitDir: string;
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

async function forget(unit: string, recordsDir: string): Promise<void> {
  try {
    await unlink(path.join(recordsDir, unit));
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT'))
      throw error;
  }
}

/**
 * Stops, disables and removes `units`, reloads systemd and forgets their failed state. Each step
 * runs for every unit even when an earlier one failed, and the failures are reported together.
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
  /* A timer goes first: stopped after its service, it could start that service again. */
  const ordered = [...units].sort(
    (left, right) => Number(right.endsWith('.timer')) - Number(left.endsWith('.timer')),
  );
  for (const unit of ordered) {
    const file = path.join(host.unitDir, unit);
    /* A unit the run never installed has nothing to stop or disable. */
    if (!(await Bun.file(file).exists())) continue;
    await step(['stop', '--', unit]);
    if (!unit.endsWith('.slice')) await step(['disable', '--', unit]);
    await unlink(file);
  }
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
  await step(['daemon-reload']);
  /* A unit that never failed, or is already unloaded, answers non-zero here: that is the goal. */
  for (const unit of units) await step(['reset-failed', '--', unit], true);
  for (const unit of units) await forget(unit, host.recordsDir);
  if (failures.length > 0) throw new Error(failures.join('\n'));
}

/**
 * Removes the recorded units of processes that are gone. A unit whose process is alive, or whose
 * id now names another process, stays: that is the direction that loses nothing.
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
  for (const unit of names) {
    if (!PROBE_UNIT.test(unit)) continue;
    const owner = Number(
      (await readFile(path.join(host.recordsDir, unit), 'utf8')).trim(),
    );
    if (
      owner === process.pid ||
      (Number.isSafeInteger(owner) && owner > 0 && alive(owner))
    )
      continue;
    orphaned.push(unit);
  }
  if (orphaned.length > 0) await removeProbeUnits(orphaned, host);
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
    sweptOnce ??= sweepProbeUnitsOfDeadRuns();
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
