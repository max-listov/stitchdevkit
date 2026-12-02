import { expect, test } from 'bun:test';
import { asksForTheWholeSuite } from './run-place-required.ts';

/*
 * A whole `bun test` on a shared node starts only with a run place; a named file or filter is a
 * targeted run. The question is read from the command line, since a preload sees no arguments.
 */
test('the whole suite is what a test command names no file, directory or filter for', () => {
  expect(asksForTheWholeSuite(['bun', 'test', ''])).toBe(true);
  expect(
    asksForTheWholeSuite(['bun', 'test', '--isolate', '--timeout', '5000', '']),
  ).toBe(true);
  expect(
    asksForTheWholeSuite(['bun', 'test', '--preload', './x.ts', '--bail', '1']),
  ).toBe(true);
  expect(asksForTheWholeSuite(['bun', 'test', '--isolate', 'test/a.test.ts', ''])).toBe(
    false,
  );
  expect(asksForTheWholeSuite(['bun', 'test', 'run-scratch'])).toBe(false);
  expect(asksForTheWholeSuite(['bun', 'test', '-t', 'name', 'packages/sdk'])).toBe(false);
  /* A worker of `--parallel` was started by a run that was already asked. */
  expect(
    asksForTheWholeSuite([
      'bun',
      'test',
      '--test-worker',
      '--isolate',
      '--preload',
      './p.ts',
    ]),
  ).toBe(false);
  expect(asksForTheWholeSuite(['bun', 'run', 'x.ts'])).toBe(false);
});
