import { expect, test } from 'bun:test';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';
import { hasCanonicalPm2LogWriter } from '../src/adapters/pm2-log-writer.ts';

const tempRoot = temporaryRoots();

test.each([
  {},
  { exec_mode: 'fork_mode', log_date_format: 'YYYY-MM-DDTHH:mm:ss' },
  { exec_mode: 'cluster_mode', log_date_format: 'YYYY-MM-DDTHH:mm:ss.SSSZ' },
  { exec_mode: 'fork_mode', log_date_format: 'YYYY-MM-DDTHH:mm:ss.SSSZ', time: true },
  {
    exec_mode: 'fork_mode',
    log_date_format: 'YYYY-MM-DDTHH:mm:ss.SSSZ',
    log_type: 'json',
  },
])('refuses a writer without per-line timezone evidence: %j', (environment) => {
  expect(hasCanonicalPm2LogWriter(environment)).toBe(false);
});

test('native PM2 migrates the retained writer and timestamps start, reload and rollback', async () => {
  const home = await tempRoot('pm2-log-writer-');
  const environmentWith = { PM2_HOME: home, TZ: 'Asia/Novosibirsk' };
  try {
    const {
      exitCode: code,
      stdout,
      stderr,
    } = await runProcess(
      ['bun', 'test', './packages/sdk/release/test/fixtures/pm2-log-writer.fixture.ts'],
      path.resolve(devkitPackageRoot, '../..'),
      { environmentWith, timeoutMs: 40_000 },
    );
    if (code !== 0) throw new Error(`${stdout}\n${stderr}`);
    expect(stdout).toContain('NATIVE_PM2_WRITER_START_RELOAD_ROLLBACK_VERIFIED');
  } finally {
    await runProcess(['pm2', 'kill'], process.cwd(), { environmentWith });
  }
}, 45_000);
