import { expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { writeFileExactMode } from '../packages/sdk/src/exact-mode-file.ts';
import { coverageResultsFile, skippedTests } from '../scripts/coverage-test-report.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();

/*
 * The coverage verdict prints which tests did not run here, because a floor measured where a
 * suite could not run is a number about the machine. That accounting reads one results file. A
 * run that wrote none skipped nothing the file could name; a file that exists and cannot be
 * read must not become the same "nothing was skipped".
 */
test('skipped tests are read from the results file, none when there is no file, and unreadable raises', async () => {
  const coverageDir = await temp('devkit-coverage-results-');
  expect(await skippedTests(coverageDir)).toEqual([]);

  const file = coverageResultsFile(coverageDir);
  await writeFileExactMode(
    file,
    [
      '<testsuites>',
      '<testcase name="runs here" classname="a"></testcase>',
      '<testcase name="needs a service manager &gt; skipped" classname="b"><skipped/></testcase>',
      '</testsuites>',
    ].join('\n'),
    { mode: 0o644 },
  );
  expect(await skippedTests(coverageDir)).toEqual(['needs a service manager > skipped']);

  const unreadableDir = await temp('devkit-coverage-unreadable-');
  await mkdir(coverageResultsFile(unreadableDir), { recursive: true });
  await expect(skippedTests(unreadableDir)).rejects.toMatchObject({ code: 'EISDIR' });
  expect(path.basename(file)).toBe(path.basename(coverageResultsFile(unreadableDir)));
});
