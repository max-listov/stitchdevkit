import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { writeFileExactMode } from '../../../src/exact-mode-file.ts';
import { refusalCode } from '../engine/refusal-code.ts';

/** Where the guardian asks the runner it launches to leave the engine's refusal. */
export const LAUNCHER_REFUSAL_FILE_ENVIRONMENT = 'DEVKIT_RELEASE_LAUNCHER_REFUSAL_FILE';

/** The name of the refusal file inside a launcher's evidence root. */
export const LAUNCHER_REFUSAL_FILE = 'refusal.json';

/** The longest refusal carried: the bound of an attempt's failure detail in the observation. */
const REFUSAL_DETAIL_CHARACTERS = 4096;

/** What the runner leaves: the engine's words for why it stopped, as it threw them. */
const LeftRefusalSchema = z.strictObject({
  schema: z.literal('release-launcher-refusal/v1'),
  detail: z.string().min(1).max(REFUSAL_DETAIL_CHARACTERS),
});

/**
 * The engine's refusal of a run, in its own words: its code and the whole sentence that begins with
 * it. Only a refusal the engine wrote with a code is carried: those are sentences the engine
 * composed for its operator, as the failure detail of an admitted attempt is. Anything else a
 * runner threw — a schema error, a path a profile named — stays on the node.
 */
export const LauncherRefusalSchema = z.strictObject({
  schema: z.literal('release-launcher-refusal/v1'),
  code: z
    .string()
    .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)+$/)
    .max(100),
  detail: z.string().min(1).max(REFUSAL_DETAIL_CHARACTERS),
});
export type LauncherRefusal = z.infer<typeof LauncherRefusalSchema>;

/**
 * Leaves the words of `error` where the guardian asked for them, in the launcher's private record
 * beside its stderr tail. Writing them never replaces the error: the caller throws on, and words
 * that cannot be written leave the reason where it always was, in the stderr tail. Whether they
 * are a refusal the operator is shown is decided where they are read, by their code.
 */
export async function leaveLauncherRefusal(
  file: string | undefined,
  error: unknown,
): Promise<void> {
  if (!file || !(error instanceof Error)) return;
  /* An empty or unreadable record is read as no refusal; the bound is the observation's. */
  const left: z.infer<typeof LeftRefusalSchema> = {
    schema: 'release-launcher-refusal/v1',
    detail: error.message.slice(0, REFUSAL_DETAIL_CHARACTERS),
  };
  // tolerates: a refusal file that cannot be written; the reason stays in the stderr tail.
  await writeFileExactMode(file, `${JSON.stringify(left)}\n`, { mode: 0o600 }).catch(
    () => undefined,
  );
}

/** The refusal the runner left in `launcherRoot`; null when it left none or none that reads. */
export async function readLauncherRefusal(
  launcherRoot: string,
): Promise<LauncherRefusal | null> {
  /*
   * tolerates: no refusal file, which is how most runs end, or one that cannot be read; the terminal
   * evidence is written after this and must not wait on it, and the stderr tail still holds the reason.
   */
  const raw = await readFile(
    path.join(launcherRoot, LAUNCHER_REFUSAL_FILE),
    'utf8',
  ).catch(() => null);
  if (raw === null || raw.length > 4 * REFUSAL_DETAIL_CHARACTERS) return null;
  try {
    const left = LeftRefusalSchema.safeParse(JSON.parse(raw));
    if (!left.success) return null;
    const code = refusalCode(left.data.detail);
    return code === null || code.length > 100
      ? null
      : { schema: 'release-launcher-refusal/v1', code, detail: left.data.detail };
  } catch {
    // tolerates: a refusal file a dying runner left half written; the stderr tail still holds the reason.
    return null;
  }
}
