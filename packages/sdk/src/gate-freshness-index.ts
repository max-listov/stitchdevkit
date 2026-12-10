import { lstat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { readBoundedRegularBytes } from './bounded-file.ts';
import { sha256Hex } from './canonical-json.ts';
import { mkdirExactMode } from './exact-mode-directory.ts';
import { isMissing } from './fs-presence.ts';
import { GitShaSchema, Sha256HexSchema, UtcInstantSchema } from './wire-primitives.ts';

const MAX_INDEX_ENTRY_BYTES = 65_536;
const MAX_INDEX_ENTRIES = 1_024;
const INDEX_KEY_PATTERN = /^[a-zA-Z0-9._-]{1,128}$/;

export const GateFreshnessIndexEntrySchema = z.strictObject({
  schema: z.literal('gate-freshness-index-entry/v1'),
  key: z.string().regex(INDEX_KEY_PATTERN),
  root: z.string().min(1).max(1_024),
  projectId: z.string().min(1).max(128).nullable(),
  repositoryId: z.string().min(1).max(200).nullable(),
  gitSha: GitShaSchema.nullable(),
  gate: z.string().min(1).max(128),
  verdict: z.enum(['pass', 'fail', 'stale']),
  recordedAt: UtcInstantSchema,
  expiresAt: UtcInstantSchema.nullable().optional(),
  worktreeFingerprint: Sha256HexSchema.nullable(),
  durationMs: z.number().int().nonnegative().nullable(),
});
export type GateFreshnessIndexEntry = z.infer<typeof GateFreshnessIndexEntrySchema>;

export function gateFreshnessIndexDir(stateRoot: string): string {
  return path.join(stateRoot, 'gate-index');
}

export function gateFreshnessIndexKey(rootPath: string, gate = 'full'): string {
  return `${sha256Hex(`${path.resolve(rootPath)}\0${gate}`).slice(0, 24)}`;
}

/**
 * Writes a node-level gate freshness summary entry atomically under `indexDir`.
 * Each checkout+gate pair writes its own file so concurrent projects never contend.
 */
export async function writeNodeGateIndexEntry(
  indexDir: string,
  entry: Omit<GateFreshnessIndexEntry, 'schema' | 'key'> & { key?: string },
): Promise<GateFreshnessIndexEntry> {
  const parsed = GateFreshnessIndexEntrySchema.parse({
    schema: 'gate-freshness-index-entry/v1',
    key: entry.key ?? gateFreshnessIndexKey(entry.root, entry.gate),
    root: entry.root,
    projectId: entry.projectId,
    repositoryId: entry.repositoryId,
    gitSha: entry.gitSha,
    gate: entry.gate,
    verdict: entry.verdict,
    recordedAt: entry.recordedAt,
    ...(entry.expiresAt === undefined ? {} : { expiresAt: entry.expiresAt }),
    worktreeFingerprint: entry.worktreeFingerprint,
    durationMs: entry.durationMs,
  });
  await mkdirExactMode(indexDir, { recursive: true, mode: 0o755 });
  const target = path.join(indexDir, `${parsed.key}.json`);
  await writeFileAtomic(target, `${JSON.stringify(parsed, null, 2)}\n`, { mode: 0o644 });
  return parsed;
}

/**
 * Reads all gate freshness summary entries from `indexDir`.
 * Missing directory yields an empty list; unreadable or corrupt entries throw so the snapshot
 * `gate` section reports `unavailable` rather than silently hiding a broken index.
 */
export async function readNodeGateIndex(
  indexDir: string,
): Promise<GateFreshnessIndexEntry[]> {
  let names: string[];
  try {
    const dirStat = await lstat(indexDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error(`gate-index-not-a-directory: ${indexDir}`);
    }
    names = await readdir(indexDir);
  } catch (error) {
    if (isMissing(error)) return [];
    throw error;
  }
  const jsonFiles = names
    .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
    .sort()
    .slice(0, MAX_INDEX_ENTRIES);
  const entries = await Promise.all(
    jsonFiles.map(async (fileName) => {
      const filePath = path.join(indexDir, fileName);
      const bytes = await readBoundedRegularBytes(filePath, MAX_INDEX_ENTRY_BYTES);
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      return GateFreshnessIndexEntrySchema.parse(JSON.parse(text));
    }),
  );
  return entries.sort((left, right) => right.recordedAt.localeCompare(left.recordedAt));
}
