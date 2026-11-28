import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runProcessSync } from './fixtures/run-process.ts';

const ROOT = path.resolve(import.meta.dir, '..');
/** Installed bytes are another project's; tests and documents name zones as examples. */
const NOT_SHIPPED = new Set(['node_modules', '.git', '.tsbuildinfo', 'test']);
const DOCUMENT = /\.md$/;
const CANDIDATE = /(?<![\w/.-])[A-Z][A-Za-z_]+(?:\/[A-Z][A-Za-z0-9_+-]*)+(?![\w/])/g;

/**
 * Whether `name` is a zone this runtime reads, aliases included (`Asia/Calcutta`, `US/Pacific`).
 * `Etc/*` names no place: `Etc/UTC` states a format, and `Etc/GMT-7` an offset, not where anybody
 * lives.
 */
function isPlaceZone(name: string): boolean {
  if (name.startsWith('Etc/')) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: name });
    return true;
  } catch {
    // tolerates: the RangeError Intl throws for a name that is not a zone; the answer is false.
    return false;
  }
}

/** The zone names a text carries, as whole names: `Europe/Berlin`, not a path segment of one. */
export function zoneNamesIn(text: string): string[] {
  return [...new Set(text.match(CANDIDATE) ?? [])].filter(isPlaceZone);
}

/**
 * The files of `packages/` the repository holds, tracked or not yet, as Git lists them: what is
 * ignored (a build a test leaves behind for a moment, `*.bun-build`) is not source, and a binary is
 * not read as text.
 */
function shippedFiles(): string[] {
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
    ROOT,
  );
  if (listed.exitCode !== 0) throw new Error(`git ls-files failed: ${listed.stderr}`);
  return listed.stdout
    .split('\0')
    .filter(
      (file) =>
        file !== '' &&
        !DOCUMENT.test(file) &&
        !file.split('/').some((part) => NOT_SHIPPED.has(part)),
    )
    .map((file) => path.join(ROOT, file));
}

test('the detector finds a whole zone name, its aliases, and nothing that only contains one', () => {
  expect(zoneNamesIn("const zone = 'Europe/Berlin';")).toEqual(['Europe/Berlin']);
  expect(zoneNamesIn('OnCalendar=*-*-* 03:00 America/Argentina/Buenos_Aires')).toEqual([
    'America/Argentina/Buenos_Aires',
  ]);
  expect(zoneNamesIn('TZ=Asia/Calcutta and US/Pacific')).toEqual([
    'Asia/Calcutta',
    'US/Pacific',
  ]);
  expect(
    zoneNamesIn('data/Europe/Berlinish, Etc/UTC, Etc/GMT-7, UTC, Content/Type'),
  ).toEqual([]);
});

/**
 * The time zone of whoever writes with this package is a declaration of theirs — a passport
 * field, an owner file, the system's zone — and never a constant shipped here: a zone compiled in
 * is somebody's city stamped into everybody's documents.
 */
test('no file this package ships names a time zone', async () => {
  const files = shippedFiles();
  expect(files.length).toBeGreaterThan(1_000);
  expect(files.some((file) => file.endsWith('.timer'))).toBe(true);
  const offenders: string[] = [];
  for (const file of files) {
    const bytes = await readFile(file).catch(() => null);
    if (bytes === null || bytes.subarray(0, 8_192).includes(0)) continue;
    for (const zone of zoneNamesIn(bytes.toString('utf8')))
      offenders.push(`${path.relative(ROOT, file)}: ${zone}`);
  }
  expect(offenders).toEqual([]);
});
