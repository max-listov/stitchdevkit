import { mkdir, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { isMissing } from '../../../src/fs-presence.ts';
import { GitShaSchema, UtcInstantSchema } from '../../../src/wire-primitives.ts';
import type { ReleaseDeployConfig } from '../contract/deploy-config.ts';
import { releaseRuntimeRoot } from '../contract/project-schema.ts';
import type { ReleaseCommandResult } from '../release/result-schema.ts';

export const MirrorRecordSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().min(1),
  invocationId: z.uuid().nullable().optional(),
  sha: GitShaSchema,
  command: z.enum(['deploy', 'rollback']),
  status: z.enum(['succeeded', 'failed']),
  stage: z.string().min(1),
  startedAt: UtcInstantSchema,
  finishedAt: UtcInstantSchema,
  detail: z.string().min(1),
});
export type MirrorRecord = z.infer<typeof MirrorRecordSchema>;

function root(config: ReleaseDeployConfig): string {
  return path.join(
    releaseRuntimeRoot(config.project),
    'state',
    'runtime',
    'mirror-intents',
  );
}

/** Persist the terminal truth of a local release for later GitHub reflection. */
export async function writeMirrorIntent(
  config: ReleaseDeployConfig,
  result: ReleaseCommandResult,
): Promise<void> {
  if (result.command === 'no-op') return;
  const record = MirrorRecordSchema.parse({
    schemaVersion: 1,
    id: result.runId ?? `${result.command}-${result.sha}-${result.startedAt}`,
    invocationId: result.invocationId ?? null,
    sha: result.sha,
    command: result.command,
    status: result.status === 'succeeded' ? 'succeeded' : 'failed',
    stage: result.failure?.stage ?? 'verified',
    startedAt: result.startedAt,
    finishedAt: result.finishedAt,
    detail: result.failure?.detail ?? `${result.command} verified`,
  });
  const directory = root(config);
  await mkdir(directory, { recursive: true });
  const target = path.join(directory, `${record.id}.json`);
  await writeFileAtomic(target, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o644 });
}

export async function readMirrorIntents(
  config: ReleaseDeployConfig,
): Promise<Array<{ file: string; record: MirrorRecord }>> {
  const directory = root(config);
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const records = [];
  for (const entry of entries.filter((name) => name.endsWith('.json')).sort()) {
    const file = path.join(directory, entry);
    records.push({ file, record: MirrorRecordSchema.parse(await Bun.file(file).json()) });
  }
  return records;
}

export async function removeMirrorIntent(file: string): Promise<void> {
  await rm(file);
}
