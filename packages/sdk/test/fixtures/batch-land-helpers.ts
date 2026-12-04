import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const BATCH_LAND_CLI = path.resolve(
  import.meta.dir,
  '../../src/batch-land/cli.ts',
);
export const QUALITY_CLI = path.resolve(
  import.meta.dir,
  '../../quality/src/semantic-cli.ts',
);

export async function writeBatchTree(
  root: string,
  files: Readonly<Record<string, string>>,
): Promise<void> {
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = path.join(root, ...relativePath.split('/'));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, content);
  }
}

export async function listBatchTempArtifacts(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.name.startsWith('.devkit-land-')) {
        found.push(path.relative(root, full));
      }
    }
  };
  await walk(root);
  return found;
}
