import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { readTextOrNull } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/json-text.ts';

/*
 * A role's `restarts` means one thing on both supervisors: the restarts the supervisor made by
 * itself since DevKit last started the role. systemd's `NRestarts` is that already: a crash counts,
 * and `systemctl restart` sets it back to 0 (measured on systemd 259). launchd's `runs` counts every
 * spawn of a loaded job, a `kickstart -k` included, so `devkit dev restart` read as a crash there.
 *
 * A bootstrap loads the job anew and `runs` starts again at 1, so it needs nothing. A kickstart
 * keeps the count running, and DevKit records where it stood once the role is up again; the
 * restarts are the spawns after that one.
 */

const LaunchdStartSchema = z.strictObject({
  schema: z.literal('launchd-dev-stand-start/v1'),
  runs: z.number().int().positive(),
});

function startFile(stateRoot: string, unit: string): string {
  return path.join(stateRoot, 'dev-stand-launchd-starts', `${unit}.json`);
}

/** Record the spawn count at DevKit's start of a role; `null` forgets it (the job was loaded anew). */
export async function recordLaunchdStart(
  stateRoot: string,
  unit: string,
  runs: number | null,
): Promise<void> {
  const file = startFile(stateRoot, unit);
  if (runs === null || runs < 1) {
    await rm(file, { force: true });
    return;
  }
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFileAtomic(
    file,
    `${JSON.stringify({ schema: 'launchd-dev-stand-start/v1', runs })}\n`,
    { mode: 0o600 },
  );
}

/** The spawn count recorded at DevKit's last kickstart of a role, or null when there is none. */
export async function readLaunchdStart(
  stateRoot: string,
  unit: string,
): Promise<number | null> {
  const raw = await readTextOrNull(startFile(stateRoot, unit));
  const parsed = LaunchdStartSchema.safeParse(raw === null ? null : parseJsonOrNull(raw));
  return parsed.success ? parsed.data.runs : null;
}

/**
 * The restarts launchd made since DevKit's last start of the role: the spawns after the recorded
 * one, or after the first when none is recorded or the job was loaded anew since (`runs` below it).
 * `null` when launchd does not say how often it spawned the job.
 */
export function launchdRestarts(
  runs: number | null | undefined,
  startedAtRuns: number | null,
): number | null {
  if (runs === undefined || runs === null) return null;
  const start = startedAtRuns !== null && startedAtRuns <= runs ? startedAtRuns : 1;
  return Math.max(0, runs - start);
}
