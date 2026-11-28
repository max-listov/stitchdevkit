import { expect, test } from 'bun:test';
import { describeSuiteTiming, junitFileTimes } from '../scripts/junit-summary.ts';

const REPORT = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<testsuites name="bun test" tests="3" time="5">',
  '  <testsuite name="a/one.test.ts" file="a/one.test.ts" tests="2" time="4.5" hostname="h">',
  '    <testsuite name="a describe" file="a/one.test.ts" line="3" tests="2" time="4.4" hostname="h">',
  '      <testcase name="x" time="2.2" />',
  '    </testsuite>',
  '  </testsuite>',
  '  <testsuite name="b/two &amp; more.test.ts" file="b/two &amp; more.test.ts" tests="1" time="0.5" hostname="h">',
  '  </testsuite>',
  '</testsuites>',
].join('\n');

test('a file is its top-level suite, and a describe inside it is not counted twice', () => {
  expect(junitFileTimes(REPORT)).toEqual([
    { file: 'a/one.test.ts', seconds: 4.5 },
    { file: 'b/two & more.test.ts', seconds: 0.5 },
  ]);
});

test('a report with no suites reads as no files, not as a failure to read', () => {
  expect(junitFileTimes('')).toEqual([]);
});

test('the line states the arithmetic that justifies or refutes the worker count', () => {
  const files = junitFileTimes(REPORT);
  const line = describeSuiteTiming({ files, wallSeconds: 2.5, workers: 4 });
  expect(line).toContain('2 files, 5.0s of file time in 2.5s wall');
  expect(line).toContain('effective parallelism 2.00 of 4 workers');
  /* The slowest file leads. */
  expect(line.indexOf('a/one.test.ts 4.5s')).toBeLessThan(
    line.indexOf('b/two & more.test.ts 0.5s'),
  );
  /* No wall clock is no parallelism rather than a division by zero. */
  expect(describeSuiteTiming({ files, wallSeconds: 0, workers: 4 })).toContain(
    'parallelism 0.00',
  );
});
