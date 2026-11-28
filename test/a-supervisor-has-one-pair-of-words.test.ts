import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { requireProcess } from './fixtures/run-process.ts';

/*
 * A node and a managed application are supervised by `systemd` or `pm2`, and no other word names either.
 * The words of the suites before 0.236.0 stay only where the history is recorded: the changelog, the
 * list of breaking changes and the history of earlier suites.
 */
const ROOT = path.resolve(import.meta.dir, '..');
const EARLIER = /\b(?:catalog-systemd|managed-systemd|transitional-pm2|pm2-compat)\b/;
const MAY_NAME_THEM = [
  /^docs\/history\//,
  /^packages\/sdk\/CHANGELOG\.md$/,
  /^packages\/sdk\/CONSUMER_BREAKING_CHANGES\.md$/,
  /^test\/a-supervisor-has-one-pair-of-words\.test\.ts$/,
];

export function filesNamingAnEarlierWord(
  files: ReadonlyArray<{ path: string; text: string }>,
): string[] {
  return files
    .filter(
      (file) =>
        EARLIER.test(file.text) &&
        !MAY_NAME_THEM.some((allowed) => allowed.test(file.path)),
    )
    .map((file) => file.path)
    .sort();
}

test('no file of the repository names a supervisor in an earlier word outside the places that record them', async () => {
  const listed = await requireProcess(
    ['git', 'ls-files', '-z', '--cached', '--others', '--exclude-standard'],
    ROOT,
  );
  const files: Array<{ path: string; text: string }> = [];
  for (const file of listed.split('\0').filter((name) => name !== '')) {
    if (/\.(png|jpg|gif|ico|tgz|lock|woff2?)$/.test(file)) continue;
    // tolerates: a tracked file deleted from the working tree is not source the candidate holds.
    const text = await readFile(path.join(ROOT, file), 'utf8').catch(() => null);
    if (text !== null) files.push({ path: file, text });
  }
  expect(files.length).toBeGreaterThan(1000);
  expect(filesNamingAnEarlierWord(files)).toEqual([]);
});

test('a file that names an earlier word is found, and one in a place that records them is not', () => {
  expect(
    filesNamingAnEarlierWord([
      { path: 'packages/sdk/release/src/x.ts', text: "mode: 'catalog-systemd'" },
      { path: 'packages/sdk/release/src/y.ts', text: "mode: 'systemd'" },
      { path: 'packages/sdk/CHANGELOG.md', text: 'the earlier `pm2-compat`' },
    ]),
  ).toEqual(['packages/sdk/release/src/x.ts']);
});
