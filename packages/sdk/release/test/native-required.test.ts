import { expect, test } from 'bun:test';
import path from 'node:path';
import { missingFrom, needs } from '../../../../test/fixtures/native-required.ts';
import { runProcess } from '../../../../test/fixtures/run-process.ts';

const probe = './test/fixtures/native-required-probe.fixture.ts';
const packageRoot = path.resolve(import.meta.dir, '..');

function probeRun(required: boolean) {
  return runProcess([process.execPath, 'test', probe], packageRoot, {
    environment: {
      PATH: Bun.env.PATH ?? '/usr/bin:/bin',
      ...(required ? { DEVKIT_REQUIRE_NATIVE: '1' } : {}),
    },
  });
}

test('a privileged test this host cannot run is skipped on an ordinary host', async () => {
  const result = await probeRun(false);
  expect(result.exitCode).toBe(0);
  expect(result.stderr).toContain('1 skip');
  expect(result.stderr).toContain('0 fail');
});

test('DEVKIT_REQUIRE_NATIVE=1 turns that skip into a failure that names what is missing', async () => {
  const result = await probeRun(true);
  expect(result.exitCode).not.toBe(0);
  expect(result.stderr).toContain('(fail) needs the impossible');
  expect(result.stderr).toContain('the host lacks a capability no host has');
  // The test that needs nothing still runs and passes under the knob.
  expect(result.stderr).toContain('1 pass');
});

test('missing capabilities are named together, and a satisfied host reports none', () => {
  expect(missingFrom(null, null)).toBeNull();
  expect(missingFrom('root (uid 0)', null, 'a linux host')).toBe(
    'root (uid 0) and a linux host',
  );
  expect(needs.root()).toBe(
    process.getuid?.() !== 0
      ? 'root (uid 0)'
      : Bun.env.DEVKIT_NATIVE_LANE === '1'
        ? null
        : 'the admitted native lane (run the file as `bun run test:native <file>`)',
  );
});
