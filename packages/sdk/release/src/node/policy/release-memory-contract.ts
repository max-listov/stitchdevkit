import { z } from 'zod';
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
  listName: 'pauseSystemd' | 'keepSystemd',
  context: z.RefinementCtx,
): void {
  const seen = new Set<string>();
  for (const [index, value] of entries.entries()) {
    if (seen.has(value)) {
      context.addIssue({
        code: 'custom',
        path: [listName, index, 'unit'],
        message: `${value} is listed more than once in ${listName}`,
      });
    } else {
      seen.add(value);
    }
  }
}

/**
 * Systemd stands on this machine that may give their memory to a release, and those that may not.
 *
 * A development stand holds gigabytes the gates need on a shared host; waiting for it to shrink
 * does not end. The owner of the machine names here which systemd units a release may pause while
 * it runs, and why — machine configuration, so no host or project name is written in the release
 * program. Beside the run envelope rather than inside it: the envelope is read strictly by every
 * engine a consumer carries, and a field added there would reject it for them.
 *
 * `keepSystemd` names the stands the owner keeps running through a release, and why: a small
 * service the owner works with is worth more than the memory it would give. When `systemdSlice`
 * is set, every loaded `.service` unit inside that slice is checked against `pauseSystemd` and
 * `keepSystemd` so forgotten development stands surface in drift checks.
 */
export const ReleaseMemoryFileSchema = z
  .strictObject({
    schema: z.literal('release-memory/v1'),
    pauseSystemd: z.array(SystemdStandSchema).min(1).max(32),
    keepSystemd: z.array(SystemdStandSchema).max(32).optional(),
    systemdSlice: z
      .string()
      .regex(SYSTEMD_SLICE_UNIT_PATTERN, 'must be a valid systemd .slice unit name')
      .optional(),
  })
  .superRefine((memory, context) => {
    const pauseSystemd = memory.pauseSystemd;
    const keepSystemd = memory.keepSystemd ?? [];

    checkDuplicateStands(
      pauseSystemd.map((entry) => entry.unit),
      'pauseSystemd',
      context,
    );
    checkDuplicateStands(
      keepSystemd.map((entry) => entry.unit),
      'keepSystemd',
      context,
    );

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
  });
export type ReleaseMemory = z.infer<typeof ReleaseMemoryFileSchema>;

/** One pausable stand entry in deterministic pause order. */
export interface DeclaredPausableStand {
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

/** Minimal systemd probe needed to judge whether `release-memory.json` matches loaded units and slice services. */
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

  const listed = [...memory.pauseSystemd, ...(memory.keepSystemd ?? [])].map(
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
    return { unreadable: true, absent, unlisted, parts };
  }
  const systemdAbsent = listed.filter((unit) => states.get(unit)?.loadState !== 'loaded');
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

function formatZodIssues(error: {
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>;
}): string {
  return error.issues
    .map((issue) => `${issue.path.map(String).join('.') || '(root)'} ${issue.message}`)
    .join('; ');
}

/**
 * Validate a candidate `release-memory.json` document against its schema and systemd.
 * Fails closed (`release-memory-unjudged`) whenever systemd is unreadable.
 */
export async function judgeReleaseMemoryPolicy(
  text: string,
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
  const inspection = await inspectReleaseMemoryDrift(parsed.data, systemd);
  if (inspection.unreadable) {
    return {
      verdict: 'refused',
      said: 'release-memory-unjudged: systemd cannot be read, so whether the list names its units cannot be judged',
    };
  }
  if (inspection.absent.length > 0 || inspection.unlisted.length > 0) {
    return {
      verdict: 'refused',
      said: `release-memory-drift: ${inspection.parts.join('; ')}`,
    };
  }
  const pauseSystemdCount = parsed.data.pauseSystemd.length;
  const keepSystemdCount = parsed.data.keepSystemd?.length ?? 0;
  const sliceSuffix = parsed.data.systemdSlice ? ` in ${parsed.data.systemdSlice}` : '';
  return {
    verdict: 'sound',
    said: `names every systemd stand: ${pauseSystemdCount} paused by a release, ${keepSystemdCount} kept running${sliceSuffix}`,
  };
}
