import { z } from 'zod';
import { runStageCommand } from '../../engine/command.ts';
import { pm2DaemonProbe, readPm2HostInventory } from '../../host-apps/pm2/inventory.ts';
import {
  type ReleaseMemoryStandKind,
  readSystemdSliceServices,
  readSystemdUnitStates,
  type SystemdUnitState,
} from '../memory/systemd-stand-control.ts';

/** The file beside the node profile naming what a short release may pause, and nothing else. */
export const RELEASE_MEMORY_FILE = 'release-memory.json';

const SYSTEMD_SERVICE_UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.@:-]*\.service$/;
const SYSTEMD_SLICE_UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*\.slice$/;

const Pm2StandSchema = z.strictObject({
  name: z.string().min(1),
  reason: z.string().min(1),
});

const SystemdStandSchema = z.strictObject({
  unit: z
    .string()
    .regex(SYSTEMD_SERVICE_UNIT_PATTERN, 'must be a valid systemd .service unit name')
    .refine(
      (unit) => !unit.endsWith('@.service'),
      'systemd template unit (@.service) is not a concrete service instance',
    ),
  reason: z.string().min(1),
});

function checkDuplicateStands(
  entries: ReadonlyArray<string>,
  listName: 'pausePm2' | 'keepPm2' | 'pauseSystemd' | 'keepSystemd',
  fieldName: 'name' | 'unit',
  context: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  for (const [index, value] of entries.entries()) {
    if (seen.has(value)) {
      context.addIssue({
        code: 'custom',
        path: [listName, index, fieldName],
        message: `${value} is listed more than once in ${listName}`,
      });
    } else {
      seen.add(value);
    }
  }
}

/**
 * Processes on this machine that may give their memory to a release, and those that may not.
 *
 * A development stand under PM2 or systemd holds gigabytes the gates need on a shared host;
 * waiting for it to shrink does not end. The owner of the machine names here which stands a
 * release may pause while it runs, and why — machine configuration, so no host or project name
 * is written in the release program. Beside the run envelope rather than inside it: the envelope
 * is read strictly by every engine a consumer carries, and a field added there would reject it
 * for them.
 *
 * `keepPm2` and `keepSystemd` name the stands the owner keeps running through a release, and
 * why: a small service the owner works with is worth more than the memory it would give. When
 * `systemdSlice` is set, every loaded `.service` unit inside that slice is checked against
 * `pauseSystemd` and `keepSystemd` so forgotten development stands surface in drift checks.
 */
export const ReleaseMemoryFileSchema = z
  .strictObject({
    schema: z.literal('release-memory/v1'),
    pausePm2: z.array(Pm2StandSchema).max(32).optional(),
    keepPm2: z.array(Pm2StandSchema).max(32).optional(),
    pauseSystemd: z.array(SystemdStandSchema).max(32).optional(),
    keepSystemd: z.array(SystemdStandSchema).max(32).optional(),
    systemdSlice: z
      .string()
      .regex(SYSTEMD_SLICE_UNIT_PATTERN, 'must be a valid systemd .slice unit name')
      .optional(),
  })
  .superRefine((memory, context) => {
    const pausePm2 = memory.pausePm2 ?? [];
    const keepPm2 = memory.keepPm2 ?? [];
    const pauseSystemd = memory.pauseSystemd ?? [];
    const keepSystemd = memory.keepSystemd ?? [];

    const totalPausable = pausePm2.length + pauseSystemd.length;
    if (totalPausable < 1) {
      context.addIssue({
        code: 'custom',
        path: memory.pausePm2 !== undefined ? ['pausePm2'] : ['pauseSystemd'],
        message:
          'at least one pausable stand must be declared in pausePm2 or pauseSystemd',
      });
    } else if (totalPausable > 32) {
      context.addIssue({
        code: 'custom',
        path: ['pauseSystemd'],
        message:
          'at most 32 pausable stands may be declared across pausePm2 and pauseSystemd',
      });
    }

    checkDuplicateStands(
      pausePm2.map((entry) => entry.name),
      'pausePm2',
      'name',
      context,
    );
    checkDuplicateStands(
      keepPm2.map((entry) => entry.name),
      'keepPm2',
      'name',
      context,
    );
    checkDuplicateStands(
      pauseSystemd.map((entry) => entry.unit),
      'pauseSystemd',
      'unit',
      context,
    );
    checkDuplicateStands(
      keepSystemd.map((entry) => entry.unit),
      'keepSystemd',
      'unit',
      context,
    );

    const pausedPm2 = new Set(pausePm2.map((stand) => stand.name));
    for (const [index, stand] of keepPm2.entries()) {
      if (pausedPm2.has(stand.name)) {
        context.addIssue({
          code: 'custom',
          path: ['keepPm2', index, 'name'],
          message: `${stand.name} is both paused and kept; a stand is in one list`,
        });
      }
    }

    const pausedSystemd = new Set(pauseSystemd.map((stand) => stand.unit));
    for (const [index, stand] of keepSystemd.entries()) {
      if (pausedSystemd.has(stand.unit)) {
        context.addIssue({
          code: 'custom',
          path: ['keepSystemd', index, 'unit'],
          message: `${stand.unit} is both paused and kept; a stand is in one list`,
        });
      }
    }

    const allPm2 = new Set([
      ...pausePm2.map((stand) => stand.name),
      ...keepPm2.map((stand) => stand.name),
    ]);
    for (const [index, stand] of pauseSystemd.entries()) {
      if (allPm2.has(stand.unit)) {
        context.addIssue({
          code: 'custom',
          path: ['pauseSystemd', index, 'unit'],
          message: `${stand.unit} is declared under both PM2 and systemd; a stand belongs to one supervisor`,
        });
      }
    }
    for (const [index, stand] of keepSystemd.entries()) {
      if (allPm2.has(stand.unit)) {
        context.addIssue({
          code: 'custom',
          path: ['keepSystemd', index, 'unit'],
          message: `${stand.unit} is declared under both PM2 and systemd; a stand belongs to one supervisor`,
        });
      }
    }
  });
export type ReleaseMemory = z.infer<typeof ReleaseMemoryFileSchema>;

/** One pausable stand entry normalized across PM2 and systemd in deterministic pause order. */
export interface DeclaredPausableStand {
  name: string;
  kind: ReleaseMemoryStandKind;
  reason: string;
}

/** Whether `memory` declares any PM2 stand (`pausePm2` or `keepPm2`). */
export function releaseMemoryHasPm2(memory: ReleaseMemory): boolean {
  return (memory.pausePm2?.length ?? 0) + (memory.keepPm2?.length ?? 0) > 0;
}

/** Whether `memory` declares any systemd stand (`pauseSystemd`, `keepSystemd`, or `systemdSlice`). */
export function releaseMemoryHasSystemd(memory: ReleaseMemory): boolean {
  return (
    (memory.pauseSystemd?.length ?? 0) + (memory.keepSystemd?.length ?? 0) > 0 ||
    memory.systemdSlice !== undefined
  );
}

/** All declared pausable stands in deterministic pause order (`pausePm2`, then `pauseSystemd`). */
export function declaredPausableStands(memory: ReleaseMemory): DeclaredPausableStand[] {
  const stands: DeclaredPausableStand[] = [];
  for (const entry of memory.pausePm2 ?? []) {
    stands.push({ name: entry.name, kind: 'pm2', reason: entry.reason });
  }
  for (const entry of memory.pauseSystemd ?? []) {
    stands.push({ name: entry.unit, kind: 'systemd', reason: entry.reason });
  }
  return stands;
}

/** Map every stand declared in `memory` (paused or kept) to its owning supervisor. */
export function releaseMemoryStandKinds(
  memory: ReleaseMemory,
): Record<string, ReleaseMemoryStandKind> {
  const kinds: Record<string, ReleaseMemoryStandKind> = {};
  for (const entry of memory.pausePm2 ?? []) kinds[entry.name] = 'pm2';
  for (const entry of memory.keepPm2 ?? []) kinds[entry.name] = 'pm2';
  for (const entry of memory.pauseSystemd ?? []) kinds[entry.unit] = 'systemd';
  for (const entry of memory.keepSystemd ?? []) kinds[entry.unit] = 'systemd';
  return kinds;
}

/** Minimal PM2 probe needed to judge whether `release-memory.json` matches PM2's apps. */
export interface ReleaseMemoryPm2Probe {
  held(): Promise<string[] | null>;
}

/** Minimal systemd probe needed to judge whether `release-memory.json` matches loaded units and slice services. */
export interface ReleaseMemorySystemdProbe {
  inspectUnits(
    units: readonly string[],
  ): Promise<ReadonlyMap<string, SystemdUnitState> | null>;
  sliceServices(slice: string): Promise<string[] | null>;
}

/** Read every app name PM2 currently holds on this machine, or null when PM2 cannot be read. */
export async function readSystemPm2Held(): Promise<string[] | null> {
  const read = await readPm2HostInventory({
    capture: runStageCommand,
    command: 'pm2',
    daemon: pm2DaemonProbe('pm2'),
  });
  if (read.status !== 'ok') return null;
  return read.processes.map((app) => app.name);
}

const DEFAULT_PM2_PROBE: ReleaseMemoryPm2Probe = {
  held: readSystemPm2Held,
};

const DEFAULT_SYSTEMD_PROBE: ReleaseMemorySystemdProbe = {
  inspectUnits: readSystemdUnitStates,
  sliceServices: readSystemdSliceServices,
};

async function inspectReleaseMemoryDrift(
  memory: ReleaseMemory,
  pm2: ReleaseMemoryPm2Probe,
  systemd: ReleaseMemorySystemdProbe,
): Promise<{
  unreadable: ReleaseMemoryStandKind[];
  absent: string[];
  unlisted: string[];
  parts: string[];
}> {
  const unreadable: ReleaseMemoryStandKind[] = [];
  const absent: string[] = [];
  const unlisted: string[] = [];
  const parts: string[] = [];

  if (releaseMemoryHasPm2(memory)) {
    const held = await pm2.held();
    if (held === null) {
      unreadable.push('pm2');
    } else {
      const listed = [...(memory.pausePm2 ?? []), ...(memory.keepPm2 ?? [])].map(
        (entry) => entry.name,
      );
      const pm2Absent = listed.filter((name) => !held.includes(name));
      const pm2Unlisted = held.filter((name) => !listed.includes(name));
      absent.push(...pm2Absent);
      unlisted.push(...pm2Unlisted);
      if (pm2Absent.length > 0) {
        parts.push(
          `${RELEASE_MEMORY_FILE} names ${pm2Absent.join(', ')}, which PM2 does not hold`,
        );
      }
      if (pm2Unlisted.length > 0) {
        parts.push(
          `PM2 holds ${pm2Unlisted.join(', ')}, which ${RELEASE_MEMORY_FILE} does not name and no release pauses`,
        );
      }
    }
  }

  if (releaseMemoryHasSystemd(memory)) {
    const listed = [...(memory.pauseSystemd ?? []), ...(memory.keepSystemd ?? [])].map(
      (entry) => entry.unit,
    );
    const states =
      listed.length > 0
        ? await systemd.inspectUnits(listed)
        : new Map<string, SystemdUnitState>();
    const sliceUnits =
      memory.systemdSlice !== undefined
        ? await systemd.sliceServices(memory.systemdSlice)
        : [];
    if (states === null || sliceUnits === null) {
      unreadable.push('systemd');
    } else {
      const systemdAbsent = listed.filter(
        (unit) => states.get(unit)?.loadState !== 'loaded',
      );
      const systemdUnlisted = sliceUnits.filter((unit) => !listed.includes(unit));
      absent.push(...systemdAbsent);
      unlisted.push(...systemdUnlisted);
      if (systemdAbsent.length > 0) {
        parts.push(
          `${RELEASE_MEMORY_FILE} names ${systemdAbsent.join(', ')}, which systemd does not have loaded`,
        );
      }
      if (systemdUnlisted.length > 0 && memory.systemdSlice !== undefined) {
        parts.push(
          `systemd slice ${memory.systemdSlice} holds ${systemdUnlisted.join(', ')}, which ${RELEASE_MEMORY_FILE} does not name and no release pauses`,
        );
      }
    }
  }

  return { unreadable, absent, unlisted, parts };
}

/**
 * Where the list of stands a release may pause and the declared supervisor(s) have parted, as one
 * sentence, or null when they match or the declared supervisor cannot be read.
 */
export async function releaseMemoryListDrift(
  memory: ReleaseMemory,
  pm2: ReleaseMemoryPm2Probe = DEFAULT_PM2_PROBE,
  systemd: ReleaseMemorySystemdProbe = DEFAULT_SYSTEMD_PROBE,
): Promise<{ absent: string[]; unlisted: string[]; said: string } | null> {
  const inspection = await inspectReleaseMemoryDrift(memory, pm2, systemd);
  if (inspection.absent.length === 0 && inspection.unlisted.length === 0) return null;
  return {
    absent: inspection.absent,
    unlisted: inspection.unlisted,
    said: inspection.parts.join('; '),
  };
}

function formatZodIssues(error: {
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>;
}): string {
  return error.issues
    .map((issue) => `${issue.path.map(String).join('.') || '(root)'} ${issue.message}`)
    .join('; ');
}

/**
 * Validate a candidate `release-memory.json` document against its schema and every supervisor it
 * declares. Fails closed (`release-memory-unjudged`) whenever a declared supervisor is unreadable,
 * and never queries a supervisor the document does not use.
 */
export async function judgeReleaseMemoryPolicy(
  text: string,
  pm2: ReleaseMemoryPm2Probe = DEFAULT_PM2_PROBE,
  systemd: ReleaseMemorySystemdProbe = DEFAULT_SYSTEMD_PROBE,
): Promise<{ verdict: 'sound' | 'refused'; said: string }> {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      verdict: 'refused',
      said: `release-memory-unreadable: not JSON: ${detail}`,
    };
  }
  const parsed = ReleaseMemoryFileSchema.safeParse(json);
  if (!parsed.success) {
    return {
      verdict: 'refused',
      said: `release-memory-unreadable: not a release-memory/v1 document: ${formatZodIssues(parsed.error)}`,
    };
  }
  const inspection = await inspectReleaseMemoryDrift(parsed.data, pm2, systemd);
  if (inspection.unreadable.length > 0) {
    const pm2Failed = inspection.unreadable.includes('pm2');
    const systemdFailed = inspection.unreadable.includes('systemd');
    if (pm2Failed && systemdFailed) {
      return {
        verdict: 'refused',
        said: 'release-memory-unjudged: PM2 and systemd cannot be read, so whether the list names their stands cannot be judged',
      };
    }
    if (systemdFailed) {
      return {
        verdict: 'refused',
        said: 'release-memory-unjudged: systemd cannot be read, so whether the list names its units cannot be judged',
      };
    }
    return {
      verdict: 'refused',
      said: 'release-memory-unjudged: PM2 cannot be read, so whether the list names its stands cannot be judged',
    };
  }
  if (inspection.absent.length > 0 || inspection.unlisted.length > 0) {
    return {
      verdict: 'refused',
      said: `release-memory-drift: ${inspection.parts.join('; ')}`,
    };
  }
  const hasPm2 = releaseMemoryHasPm2(parsed.data);
  const hasSystemd = releaseMemoryHasSystemd(parsed.data);
  const pausePm2Count = parsed.data.pausePm2?.length ?? 0;
  const keepPm2Count = parsed.data.keepPm2?.length ?? 0;
  const pauseSystemdCount = parsed.data.pauseSystemd?.length ?? 0;
  const keepSystemdCount = parsed.data.keepSystemd?.length ?? 0;
  if (hasPm2 && !hasSystemd) {
    return {
      verdict: 'sound',
      said: `names every stand PM2 holds: ${pausePm2Count} paused by a release, ${keepPm2Count} kept running`,
    };
  }
  if (!hasPm2 && hasSystemd) {
    const sliceSuffix = parsed.data.systemdSlice ? ` in ${parsed.data.systemdSlice}` : '';
    return {
      verdict: 'sound',
      said: `names every systemd stand: ${pauseSystemdCount} paused by a release, ${keepSystemdCount} kept running${sliceSuffix}`,
    };
  }
  return {
    verdict: 'sound',
    said: `names every PM2 and systemd stand: ${pausePm2Count + pauseSystemdCount} paused by a release (${pausePm2Count} PM2, ${pauseSystemdCount} systemd), ${keepPm2Count + keepSystemdCount} kept running`,
  };
}
