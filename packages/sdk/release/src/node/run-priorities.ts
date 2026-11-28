import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { parseJsonOrNull } from '../../../src/index.ts';
import { resolveHostAppsProfileFile } from '../host-apps/profile-location.ts';
import { RunWorkloadError } from '../run/workload/errors.ts';

/** The file beside the node profile that orders the projects in the node's line for a run place. */
export const NODE_RUN_PRIORITIES_FILE = 'run-priorities.json';

/**
 * Which projects go first when several wait for the node's run place, in the operator's words.
 *
 * Beside the profile and the run envelope rather than inside either, for the reason the envelope
 * is beside the profile: older engines parse those strictly, and a key they do not know would
 * reject the whole file. A project the file does not name has priority 0; a higher number is
 * admitted before a lower one, and waiters of one priority in the order they began to wait.
 */
export const NodeRunPrioritiesFileSchema = z.strictObject({
  schema: z.literal('node-run-priorities/v1'),
  projects: z
    .array(
      z.strictObject({
        project: z.string().min(1),
        priority: z.number().int().min(1).max(100),
        reason: z.string().min(1).regex(/\S/),
      }),
    )
    .refine(
      (entries) => new Set(entries.map((entry) => entry.project)).size === entries.length,
      'each project is named once',
    ),
});
export type NodeRunPriorities = z.infer<typeof NodeRunPrioritiesFileSchema>;

/**
 * The node's priorities, or none when it declares none. A file that is there and does not parse is
 * refused by name: read as «no priorities», it would quietly put the project the operator named
 * first behind everyone.
 */
export async function readNodeRunPriorities(
  profileFile?: string,
): Promise<NodeRunPriorities | null> {
  const file = path.join(
    path.dirname(await resolveHostAppsProfileFile(profileFile ? { profileFile } : {})),
    NODE_RUN_PRIORITIES_FILE,
  );
  const raw = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isMissing(error)) return null;
    throw new RunWorkloadError('run-priorities-unreadable', 'node priorities IO failed', {
      cause: error,
    });
  });
  if (raw === null) return null;
  const parsed = NodeRunPrioritiesFileSchema.safeParse(parseJsonOrNull(raw));
  if (!parsed.success)
    throw new RunWorkloadError(
      'run-priorities-unreadable',
      `${file} is not a node-run-priorities/v1 document: ${parsed.error.issues
        .map((issue) => `${issue.path.join('.') || '(root)'} ${issue.message}`)
        .join('; ')}`,
    );
  return parsed.data;
}

/** The priority the node gives a project: what the file names, or 0. */
export function runPriorityOf(
  project: string | null,
  priorities: NodeRunPriorities | null,
): number {
  if (project === null || priorities === null) return 0;
  return priorities.projects.find((entry) => entry.project === project)?.priority ?? 0;
}
