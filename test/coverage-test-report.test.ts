import { expect, test } from 'bun:test';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseLcov } from '../scripts/coverage-floor.ts';
import {
  completeJunit,
  coverageResultsFile,
  mergedCoverageReports,
  readCoveragePhase,
} from '../scripts/coverage-test-report.ts';
import { temporaryRoots } from './fixtures/temp-root.ts';

const temp = temporaryRoots();

export function phaseXml(file: string, skip = false): string {
  return [
    `<testsuites tests="1" assertions="1" failures="0" skipped="${Number(skip)}">`,
    `  <testsuite file="${file}" tests="1" time="1">`,
    '    <testsuite name="nested" time="1">',
    '      <testcase name="one &amp; two &gt; three" assertions="1">' +
      (skip ? '<skipped/>' : '') +
      '</testcase>',
    '    </testsuite>',
    '  </testsuite>',
    '</testsuites>',
  ].join('\n');
}

async function phase(file: string, lcov: string, skip = false) {
  const root = await temp('devkit-coverage-phase-');
  await writeFile(path.join(root, 'lcov.info'), lcov);
  await writeFile(coverageResultsFile(root), phaseXml(file, skip));
  return readCoveragePhase(root);
}

test('all phase records union by source line, while nested suites, skips and counts remain exact', async () => {
  const a = await phase(
    'test/one.test.ts',
    'SF:scripts/example.ts\nDA:1,1\nDA:2,0\nend_of_record\n',
  );
  const b = await phase(
    'test/two.test.ts',
    'SF:scripts/example.ts\nDA:2,1\nDA:3,0\nend_of_record\n',
    true,
  );
  for (const reports of [
    [a, b],
    [b, a],
  ]) {
    const merged = mergedCoverageReports(reports, 2);
    expect(parseLcov(merged.lcov).get('scripts/example.ts')).toEqual({
      found: 3,
      hit: 2,
    });
    expect(merged.files).toHaveLength(2);
    expect(merged.tests).toBe(2);
    expect(merged.skipped).toEqual(['one & two > three']);
    expect(completeJunit(merged.junit).files).toHaveLength(2);
    expect(merged.junit).toContain('<testsuite name="nested"');
  }
  expect(() => mergedCoverageReports([a, a], 2)).toThrow('more than one');
});

test('a missing, unreadable, empty or incomplete phase report never becomes success', async () => {
  const root = await temp('devkit-coverage-incomplete-');
  await expect(readCoveragePhase(root)).rejects.toMatchObject({ code: 'ENOENT' });
  await writeFile(path.join(root, 'lcov.info'), '');
  await expect(readCoveragePhase(root)).rejects.toThrow('LCOV report is empty');
  await writeFile(path.join(root, 'lcov.info'), 'SF:source.ts\nDA:1,1\nend_of_record\n');
  await expect(readCoveragePhase(root)).rejects.toMatchObject({ code: 'ENOENT' });
  await mkdir(coverageResultsFile(root));
  await expect(readCoveragePhase(root)).rejects.toMatchObject({ code: 'EISDIR' });
  const other = await temp('devkit-coverage-partial-lcov-');
  await writeFile(path.join(other, 'lcov.info'), 'SF:source.ts\nDA:1,1\n');
  await expect(readCoveragePhase(other)).rejects.toThrow(
    'LCOV report is empty or incomplete',
  );
});

test('JUnit refuses truncated, mismatched, empty, failed or misleading counts including self-closing failures', () => {
  const good = phaseXml('test/one.test.ts');
  expect(completeJunit(good).tests).toBe(1);
  const bad = [
    '',
    good.replace('</testsuites>', ''),
    good.replace('</testcase>', '</testsuite>'),
    good.replace('tests="1"', 'tests="0"'),
    good.replace('tests="1"', 'tests="2"'),
    good.replace('failures="0"', 'failures="1"'),
    good.replace('</testcase>', '<failure/></testcase>'),
    good.replace('</testcase>', '<error/></testcase>'),
    good.replace('</testcase>', '<failure</testcase>'),
    good.replace('<testcase ', '<testcase broken '),
    good.replace('tests="1"', 'tests="1" tests="1"'),
    good.replace('skipped="0"', 'skipped="1"'),
    good.replace(' assertions="1"', ''),
  ];
  for (const raw of bad) expect(() => completeJunit(raw)).toThrow();
});
