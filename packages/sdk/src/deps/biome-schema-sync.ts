import { stat } from 'node:fs/promises';
import path from 'node:path';
import { applyEdits, modify, parse } from 'jsonc-parser';
import { writeFileAtomic } from 'stitchkit/files';
import { readBoundedRegularFileOrNull } from '../bounded-file.ts';
import { detectIndent, detectNewline } from '../consumer-update/manifest-edit.ts';
import { SemanticVersionSchema } from '../semantic-version.ts';
import type { PlannedDependencyChange } from './upgrade-plan.ts';

const MAX_BIOME_CONFIG_BYTES = 1_048_576;
const BIOME_PACKAGE_NAME = '@biomejs/biome';
const BIOME_CONFIG_NAMES = ['biome.json', 'biome.jsonc'] as const;
const BIOME_SCHEMA_URL_RE =
  /^https:\/\/biomejs\.dev\/schemas\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\/schema\.json$/u;

export interface PlannedBiomeSchemaUpdate {
  readonly absolutePath: string;
  readonly relativePath: string;
  readonly from: string;
  readonly to: string;
  readonly nextText: string;
}

function resolvedBiomeVersion(
  changes: readonly PlannedDependencyChange[],
): string | null {
  for (const change of changes) {
    if (change.packageName !== BIOME_PACKAGE_NAME) continue;
    if (
      change.target !== undefined &&
      SemanticVersionSchema.safeParse(change.target).success
    ) {
      return change.target;
    }
    const bare = change.to.replace(/^[~^]/u, '');
    if (SemanticVersionSchema.safeParse(bare).success) {
      return bare;
    }
  }
  return null;
}

/**
 * When `@biomejs/biome` moves to a newer version, update any matching
 * `https://biomejs.dev/schemas/<ver>/schema.json` in `biome.json` / `biome.jsonc`
 * so Biome does not immediately warn about a stale schema URL.
 */
export async function planBiomeSchemaSync(input: {
  readonly projectRoot: string;
  readonly installRoots: readonly string[];
  readonly changes: readonly PlannedDependencyChange[];
}): Promise<PlannedBiomeSchemaUpdate[]> {
  const targetVersion = resolvedBiomeVersion(input.changes);
  if (targetVersion === null) return [];
  const nextSchema = `https://biomejs.dev/schemas/${targetVersion}/schema.json`;
  const directories = [...new Set([input.projectRoot, ...input.installRoots])];
  const planned: PlannedBiomeSchemaUpdate[] = [];
  for (const dir of directories) {
    for (const filename of BIOME_CONFIG_NAMES) {
      const absolutePath = path.join(dir, filename);
      const rawText = await readBoundedRegularFileOrNull(
        absolutePath,
        MAX_BIOME_CONFIG_BYTES,
      );
      if (rawText === null) continue;
      const parsed: unknown = parse(rawText);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        continue;
      }
      const currentSchema = Reflect.get(parsed, '$schema');
      if (typeof currentSchema !== 'string') continue;
      const match = BIOME_SCHEMA_URL_RE.exec(currentSchema);
      if (match === null || match[1] === targetVersion) continue;
      const indent = detectIndent(rawText);
      const newline = detectNewline(rawText);
      const edits = modify(rawText, ['$schema'], nextSchema, {
        formattingOptions: {
          insertSpaces: !indent.startsWith('\t'),
          tabSize: indent.startsWith('\t') ? 1 : indent.length,
          eol: newline,
        },
      });
      const nextText = applyEdits(rawText, edits);
      if (nextText === rawText) continue;
      planned.push({
        absolutePath,
        relativePath: path
          .relative(input.projectRoot, absolutePath)
          .replaceAll('\\', '/'),
        from: currentSchema,
        to: nextSchema,
        nextText,
      });
    }
  }
  return planned;
}

export async function writeBiomeSchemaUpdates(
  updates: readonly PlannedBiomeSchemaUpdate[],
): Promise<void> {
  for (const update of updates) {
    const existingMode = (await stat(update.absolutePath)).mode & 0o777;
    await writeFileAtomic(update.absolutePath, update.nextText, {
      mode: existingMode || 0o644,
    });
  }
}
