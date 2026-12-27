import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';

/**
 * Working directory (checkout root) a run was started in, stored beside its admission or queue
 * entry (`run-places/cwd-<id>.json`) so older DevKit versions on the same node continue reading
 * `run-admissions/v2`, `run-queue/v1`, `run-launcher/v1`, and `run-waiter-meta/v1` strictly
 * without seeing unknown keys.
 */
const RunCwdRecordSchema = z.strictObject({
  schema: z.literal('run-cwd/v1'),
  id: z.uuid(),
  cwd: z.string().min(1).max(4096),
});

function cwdFile(stateRoot: string, id: string): string {
  return path.join(stateRoot, 'run-places', `cwd-${z.uuid().parse(id)}.json`);
}

/** Resolve an explicit or ambient working directory without failing if the process cwd vanished. */
export function resolveRunCwd(explicit?: string | null): string | null {
  if (explicit === null) return null;
  if (explicit !== undefined) {
    const trimmed = explicit.trim();
    return trimmed.length > 0 ? path.resolve(trimmed) : null;
  }
  try {
    const current = process.cwd();
    return current.length > 0 ? current : null;
  } catch {
    // tolerates: a removed working directory leaves cwd null rather than blocking admission.
    return null;
  }
}

/** Written beside the launcher or waiter record of the same id, in the directory that record made. */
export async function writeRunCwd(
  stateRoot: string,
  id: string,
  cwd: string,
): Promise<void> {
  await writeFileAtomic(
    cwdFile(stateRoot, id),
    `${JSON.stringify(
      RunCwdRecordSchema.parse({
        schema: 'run-cwd/v1',
        id,
        cwd: path.resolve(cwd),
      }),
      null,
      2,
    )}\n`,
    { mode: 0o640, durability: 'directory' },
  );
}

/** Read the working directory recorded beside a holder or waiter, or `null` when absent. */
export async function readRunCwd(stateRoot: string, id: string): Promise<string | null> {
  const raw = await readFile(cwdFile(stateRoot, id), 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw error;
  });
  return raw === null ? null : RunCwdRecordSchema.parse(JSON.parse(raw)).cwd;
}

export async function removeRunCwd(stateRoot: string, id: string): Promise<void> {
  await rm(cwdFile(stateRoot, id), { force: true });
}
