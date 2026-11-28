import { z } from 'zod';
import { runStageCommand } from '../../engine/command.ts';
import { pm2DaemonProbe, readPm2HostInventory } from '../../host-apps/pm2/inventory.ts';

/** The file beside the node profile naming what a short release may pause, and nothing else. */
export const RELEASE_MEMORY_FILE = 'release-memory.json';

const Pm2StandSchema = z.strictObject({
  name: z.string().min(1),
  reason: z.string().min(1),
});

/**
 * Processes on this machine that may give their memory to a release, and those that may not.
 *
 * A development stand under PM2 holds gigabytes the gates need on a shared host; waiting for it
 * to shrink does not end. The owner of the machine names here which stands a release may pause
 * while it runs, and why — machine configuration, so no host or project name is written in the
 * release program. Beside the run envelope rather than inside it: the envelope is read strictly by
 * every engine a consumer carries, and a field added there would reject it for them.
 *
 * `keepPm2` names the stands the owner keeps running through a release, and why: a small service
 * the owner works with is worth more than the memory it would give. A stand in neither list is
 * named by every release as the list falling behind, so a stand kept on purpose is declared, not
 * left out, or the line that finds a forgotten stand is said about it too and stops being read.
 */
export const ReleaseMemoryFileSchema = z
  .strictObject({
    schema: z.literal('release-memory/v1'),
    pausePm2: z.array(Pm2StandSchema).min(1).max(32),
    keepPm2: z.array(Pm2StandSchema).max(32).optional(),
  })
  .superRefine((memory, context) => {
    const paused = new Set(memory.pausePm2.map((stand) => stand.name));
    for (const [index, stand] of (memory.keepPm2 ?? []).entries()) {
      if (paused.has(stand.name)) {
        context.addIssue({
          code: 'custom',
          path: ['keepPm2', index, 'name'],
          message: `${stand.name} is both paused and kept; a stand is in one list`,
        });
      }
    }
  });
export type ReleaseMemory = z.infer<typeof ReleaseMemoryFileSchema>;

/** Minimal PM2 probe needed to judge whether `release-memory.json` matches PM2's apps. */
export interface ReleaseMemoryPm2Probe {
  held(): Promise<string[] | null>;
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

/**
 * Where the list of stands a release may pause and PM2 have parted, as one sentence, or null
 * when they name the same apps or PM2 cannot be read.
 */
export async function releaseMemoryListDrift(
  memory: ReleaseMemory,
  pm2: ReleaseMemoryPm2Probe = DEFAULT_PM2_PROBE,
): Promise<{ absent: string[]; unlisted: string[]; said: string } | null> {
  const held = await pm2.held();
  if (held === null) return null;
  const listed = [...memory.pausePm2, ...(memory.keepPm2 ?? [])].map(
    (entry) => entry.name,
  );
  const absent = listed.filter((name) => !held.includes(name));
  const unlisted = held.filter((name) => !listed.includes(name));
  if (absent.length === 0 && unlisted.length === 0) return null;
  const said = [
    absent.length > 0
      ? `${RELEASE_MEMORY_FILE} names ${absent.join(', ')}, which PM2 does not hold`
      : null,
    unlisted.length > 0
      ? `PM2 holds ${unlisted.join(', ')}, which ${RELEASE_MEMORY_FILE} does not name and no release pauses`
      : null,
  ]
    .filter((part) => part !== null)
    .join('; ');
  return { absent, unlisted, said };
}
