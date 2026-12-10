import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { isMissing } from 'stitchdevkit/fs';
import { writeFileAtomic } from 'stitchkit/files';
import { z } from 'zod';
import { runProcessSync } from './run-process.ts';

/*
 * PM2 leaves the packages one step at a time, and each step must leave fewer mentions than the
 * one before. The record below is the count of `pm2` (any case) in every file of `packages/` Git
 * lists, and the guard holds the tree to it exactly: a file that grows, or a new file that names
 * PM2, is refused, and a file that shrank asks for the record to shrink with it, so the record
 * never keeps room for a mention that has already left. The release history (the changelog and the
 * list of breaking changes) is the one place PM2 stays.
 */

export const repositoryRoot = path.resolve(import.meta.dir, '..', '..');
export const RATCHET_FILE = path.join(repositoryRoot, 'test', 'pm2-ratchet.json');

const HISTORY = new Set([
  'packages/sdk/CHANGELOG.md',
  'packages/sdk/CONSUMER_BREAKING_CHANGES.md',
]);
const MENTION = /pm2/gi;

export const Pm2RatchetSchema = z.strictObject({
  schema: z.literal('pm2-ratchet/v1'),
  reason: z.string().min(1),
  files: z.record(z.string().min(1), z.number().int().positive()),
});
export type Pm2Ratchet = z.infer<typeof Pm2RatchetSchema>;

/** How many times `text` names PM2, in any case. */
export function pm2Mentions(text: string): number {
  return text.match(MENTION)?.length ?? 0;
}

/** The files under `packages/` Git lists (tracked or not ignored), without the release history. */
function packageFiles(root: string): string[] {
  const listed = runProcessSync(
    [
      'git',
      'ls-files',
      '--cached',
      '--others',
      '--exclude-standard',
      '-z',
      '--',
      'packages',
    ],
    root,
  );
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout
    .split('\0')
    .filter((file) => file !== '' && !HISTORY.has(file))
    .sort();
}

/** The mention count of every file that names PM2; a binary (a NUL byte) is not read as text. */
export async function measurePm2Mentions(root: string): Promise<Record<string, number>> {
  const counts: Record<string, number> = {};
  for (const file of packageFiles(root)) {
    // tolerates: a tracked file deleted from the working tree (ENOENT only) holds no mention.
    const bytes = await readFile(path.join(root, file)).catch((error: unknown) => {
      if (isMissing(error)) return null;
      throw error;
    });
    if (bytes === null || bytes.includes(0)) continue;
    const count = pm2Mentions(bytes.toString('utf8'));
    if (count > 0) counts[file] = count;
  }
  return counts;
}

/** Each way the measured tree and the record part, in words a step can act on. */
export function ratchetFindings(
  measured: Readonly<Record<string, number>>,
  recorded: Readonly<Record<string, number>>,
): string[] {
  const findings: string[] = [];
  for (const [file, count] of Object.entries(measured)) {
    const allowed = recorded[file];
    if (allowed === undefined)
      findings.push(`${file}: names PM2 ${count} times and is not in the record`);
    else if (count > allowed)
      findings.push(`${file}: names PM2 ${count} times, the record allows ${allowed}`);
    else if (count < allowed)
      findings.push(
        `${file}: names PM2 ${count} times, lower the record from ${allowed}`,
      );
  }
  for (const [file, allowed] of Object.entries(recorded)) {
    if (measured[file] === undefined)
      findings.push(
        `${file}: no longer names PM2, remove it from the record (was ${allowed})`,
      );
  }
  return findings.sort();
}

/** Write the record of the current tree, keeping the stated reason; a step runs it after its cut. */
export async function writePm2Ratchet(root: string): Promise<Pm2Ratchet> {
  const previous = Pm2RatchetSchema.parse(
    JSON.parse(await readFile(RATCHET_FILE, 'utf8')),
  );
  const next: Pm2Ratchet = { ...previous, files: await measurePm2Mentions(root) };
  await writeFileAtomic(RATCHET_FILE, `${JSON.stringify(next, null, 2)}\n`, {
    mode: 0o644,
  });
  return next;
}

if (import.meta.main) {
  if (!process.argv.includes('--write'))
    throw new Error('usage: bun test/fixtures/pm2-ratchet.ts --write');
  const written = await writePm2Ratchet(repositoryRoot);
  const total = Object.values(written.files).reduce((sum, count) => sum + count, 0);
  console.log(
    `pm2 ratchet: ${Object.keys(written.files).length} files, ${total} mentions`,
  );
}
