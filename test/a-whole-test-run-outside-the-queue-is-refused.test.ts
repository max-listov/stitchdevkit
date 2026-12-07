import { expect, test } from 'bun:test';
import { asksForTheWholeSuite, readProcessCmdline } from './run-place-required.ts';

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

test('non-linux hosts recover the real bun test command line via ps without reading /proc', async () => {
  const bareSuite = await readProcessCmdline({
    platform: 'darwin',
    readPsArgs: async () => '/opt/bun/bin/bun test --isolate',
  });
  expect(bareSuite).toEqual(['/opt/bun/bin/bun', 'test', '--isolate']);
  expect(asksForTheWholeSuite(bareSuite)).toBe(true);

  const targeted = await readProcessCmdline({
    platform: 'darwin',
    readPsArgs: async () =>
      'bun test --isolate packages/sdk/release/test/macos-signed-bundle.test.ts',
  });
  expect(asksForTheWholeSuite(targeted)).toBe(false);

  const fallback = await readProcessCmdline({
    platform: 'darwin',
    argv: ['bun', 'test', 'test/a.test.ts'],
    readPsArgs: async () => null,
  });
  expect(fallback).toEqual(['bun', 'test', 'test/a.test.ts']);

  const linuxParsed = await readProcessCmdline({
    platform: 'linux',
    readLinuxCmdline: () => 'bun\0test\0--isolate\0',
  });
  expect(linuxParsed).toEqual(['bun', 'test', '--isolate', '']);
  expect(asksForTheWholeSuite(linuxParsed)).toBe(true);

  const liveHost = await readProcessCmdline();
  expect(liveHost.length).toBeGreaterThan(0);
  expect(asksForTheWholeSuite(liveHost)).toBe(false);
});
