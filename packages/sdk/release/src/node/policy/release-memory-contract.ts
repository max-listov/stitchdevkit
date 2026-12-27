import {
  type ReleaseMemoryStandKind,
  readSystemdSliceServices,
  readSystemdUnitStates,
  type SystemdUnitState,
} from '../memory/systemd-stand-control.ts';

interface SystemdStand {
  readonly unit: string;
  readonly reason: string;
}

/**
 * Systemd stands on this machine that may give their memory to a run, and those that may not.
 *
 * A development stand holds gigabytes the gates need on a shared host; waiting for it to shrink
 * does not end. The owner of the machine names in its settings which units a run may pause while it
 * works, and why, so no host or project name is written in the release program.
 *
 * `keepSystemd` names the stands the owner keeps running through a run: a small service the owner
 * works with is worth more than the memory it would give. When `systemdSlice` is set, every loaded
 * service inside that slice is compared with both lists, so a forgotten stand is named.
 */
export interface ReleaseMemory {
  readonly pauseSystemd: readonly SystemdStand[];
  readonly keepSystemd: readonly SystemdStand[];
  readonly systemdSlice: string | null;
}

/** One pausable stand entry in deterministic pause order. */
interface DeclaredPausableStand {
  name: string;
  kind: ReleaseMemoryStandKind;
  reason: string;
}

/** All declared pausable stands in deterministic pause order. */
export function declaredPausableStands(memory: ReleaseMemory): DeclaredPausableStand[] {
  return memory.pauseSystemd.map((entry) => ({
    name: entry.unit,
    kind: 'systemd',
    reason: entry.reason,
  }));
}

/** Minimal systemd probe needed to judge whether the lists match loaded units and slice services. */
export interface ReleaseMemorySystemdProbe {
  inspectUnits(
    units: readonly string[],
  ): Promise<ReadonlyMap<string, SystemdUnitState> | null>;
  sliceServices(slice: string): Promise<string[] | null>;
}

const DEFAULT_SYSTEMD_PROBE: ReleaseMemorySystemdProbe = {
  inspectUnits: readSystemdUnitStates,
  sliceServices: readSystemdSliceServices,
};

async function inspectReleaseMemoryDrift(
  memory: ReleaseMemory,
  systemd: ReleaseMemorySystemdProbe,
): Promise<{
  unreadable: boolean;
  absent: string[];
  unlisted: string[];
  parts: string[];
}> {
  const absent: string[] = [];
  const unlisted: string[] = [];
  const parts: string[] = [];

  const listed = [...memory.pauseSystemd, ...memory.keepSystemd].map(
    (entry) => entry.unit,
  );
  const states =
    listed.length > 0
      ? await systemd.inspectUnits(listed)
      : new Map<string, SystemdUnitState>();
  const sliceUnits =
    memory.systemdSlice !== null ? await systemd.sliceServices(memory.systemdSlice) : [];
  if (states === null || sliceUnits === null) {
    return { unreadable: true, absent, unlisted, parts };
  }
  const systemdAbsent = listed.filter((unit) => states.get(unit)?.loadState !== 'loaded');
  const systemdUnlisted = sliceUnits.filter((unit) => !listed.includes(unit));
  absent.push(...systemdAbsent);
  unlisted.push(...systemdUnlisted);
  if (systemdAbsent.length > 0) {
    parts.push(
      `the node's settings name ${systemdAbsent.join(', ')}, which systemd does not have loaded`,
    );
  }
  if (systemdUnlisted.length > 0 && memory.systemdSlice !== null) {
    parts.push(
      `systemd slice ${memory.systemdSlice} holds ${systemdUnlisted.join(', ')}, which neither pause-stands nor keep-stands names`,
    );
  }

  return { unreadable: false, absent, unlisted, parts };
}

/**
 * Where the list of stands a release may pause and systemd have parted, as one sentence,
 * or null when they match or systemd cannot be read.
 */
export async function releaseMemoryListDrift(
  memory: ReleaseMemory,
  systemd: ReleaseMemorySystemdProbe = DEFAULT_SYSTEMD_PROBE,
): Promise<{ absent: string[]; unlisted: string[]; said: string } | null> {
  const inspection = await inspectReleaseMemoryDrift(memory, systemd);
  if (inspection.unreadable) return null;
  if (inspection.absent.length === 0 && inspection.unlisted.length === 0) return null;
  return {
    absent: inspection.absent,
    unlisted: inspection.unlisted,
    said: inspection.parts.join('; '),
  };
}
