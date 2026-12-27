import { mkdir, readdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from 'stitchkit/files';
import { orNullWhenAbsent, readTextOrNull } from '../../../../src/fs-presence.ts';

/** Under the state root of a node: the earlier texts of the files DevKit writes for it. */
export const NODE_FILE_HISTORY_DIRECTORY = 'node-policy-history';

const MAX_HISTORY_SNAPSHOTS_PER_FILE = 50;

function writePolicyFile(file: string, text: string): Promise<void> {
  return writeFileAtomic(file, text, { mode: 0o644, durability: 'directory' });
}

function historyStamp(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

/** Archive a replaced policy revision under `historyDir` and prune older snapshots beyond the cap. */
async function archivePreviousPolicy(
  historyDir: string,
  entryName: string,
  previousText: string,
  now: Date,
): Promise<string> {
  const name = entryName.replaceAll('/', '-');
  await mkdir(historyDir, { recursive: true });
  const baseStamp = historyStamp(now);
  let snapshotFile = path.join(historyDir, `${baseStamp}-${name}`);
  for (let suffix = 1; (await readTextOrNull(snapshotFile)) !== null; suffix += 1) {
    snapshotFile = path.join(historyDir, `${baseStamp}-${suffix}-${name}`);
  }
  await writePolicyFile(snapshotFile, previousText);
  const matching = ((await orNullWhenAbsent(() => readdir(historyDir))) ?? [])
    .filter((entry) => entry.endsWith(`-${name}`))
    .sort();
  for (const stale of matching.slice(
    0,
    Math.max(0, matching.length - MAX_HISTORY_SNAPSHOTS_PER_FILE),
  )) {
    await orNullWhenAbsent(() => unlink(path.join(historyDir, stale)));
  }
  return snapshotFile;
}

export async function installNodeFile(
  entry: { readonly name: string; readonly text: string },
  to: string,
  historyDir: string | null,
  now: Date,
  originLabel: string,
): Promise<string[]> {
  const target = path.join(to, entry.name);
  const installed = await readTextOrNull(target);
  if (installed === entry.text) return [`${target}: unchanged`];
  const lines: string[] = [];
  if (installed !== null && historyDir !== null) {
    const saved = await archivePreviousPolicy(historyDir, entry.name, installed, now);
    lines.push(`${entry.name}: previous revision saved to ${saved}`);
  }
  await mkdir(path.dirname(target), { recursive: true });
  await writePolicyFile(target, entry.text);
  lines.push(`${target}: written from ${originLabel}`);
  return lines;
}
