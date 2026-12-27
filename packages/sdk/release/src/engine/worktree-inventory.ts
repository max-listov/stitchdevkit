import path from 'node:path';
import { z } from 'zod';
import { GitShaSchema } from '../../../src/wire-primitives.ts';
import {
  runStageCommand,
  STAGE_OUTPUT_MAX_BYTES,
  STAGE_QUERY_TIMEOUT_MS,
} from './command.ts';

const GitWorktreeEntrySchema = z.object({
  path: z.string().min(1),
  head: GitShaSchema.nullable(),
  bare: z.boolean(),
  detached: z.boolean(),
  locked: z.boolean(),
  prunable: z.boolean(),
});
export type GitWorktreeEntry = z.infer<typeof GitWorktreeEntrySchema>;

function parseGitWorktreePorcelain(bytes: string): GitWorktreeEntry[] {
  const records: Array<Record<string, string | true>> = [];
  let current: Record<string, string | true> = {};
  for (const field of bytes.split('\0')) {
    if (!field) {
      if (Object.keys(current).length > 0) records.push(current);
      current = {};
      continue;
    }
    const separator = field.indexOf(' ');
    if (separator < 0) current[field] = true;
    else current[field.slice(0, separator)] = field.slice(separator + 1);
  }
  if (Object.keys(current).length > 0) records.push(current);
  return records.map((record) =>
    GitWorktreeEntrySchema.parse({
      path: path.resolve(String(record.worktree ?? '')),
      head: typeof record.HEAD === 'string' ? record.HEAD : null,
      bare: record.bare === true,
      detached: record.detached === true,
      locked: record.locked !== undefined,
      prunable: record.prunable !== undefined,
    }),
  );
}

export async function readGitWorktreeInventory(
  repositoryRoot: string,
): Promise<Map<string, GitWorktreeEntry>> {
  const output = await runStageCommand({
    command: 'git',
    args: ['worktree', 'list', '--porcelain', '-z'],
    cwd: repositoryRoot,
    pathPolicy: 'bounded-system',
    descendants: 'terminate-after-leader',
    timeoutMs: STAGE_QUERY_TIMEOUT_MS,
    output: { capture: { maxBytes: STAGE_OUTPUT_MAX_BYTES }, exit: 'require-zero' },
  });
  return new Map(
    parseGitWorktreePorcelain(output.stdout).map((entry) => [
      path.resolve(entry.path),
      entry,
    ]),
  );
}
