import { expect, test } from 'bun:test';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const tempRoot = temporaryRoots();

test('native PM2 gives a process the stop window its declaration states', async () => {
  const home = await tempRoot.forSockets('pm2-stop-window-');
  const environmentWith = { PM2_HOME: home };
  try {
    const {
      exitCode: code,
      stdout,
      stderr,
    } = await runProcess(
      ['bun', 'test', './packages/sdk/release/test/fixtures/pm2-stop-window.fixture.ts'],
      path.resolve(devkitPackageRoot, '../..'),
      { environmentWith, timeoutMs: 60_000 },
    );
    if (code !== 0) throw new Error(`${stdout}\n${stderr}`);
    expect(stdout).toContain('NATIVE_PM2_STOP_WINDOW_VERIFIED');
  } finally {
    await runProcess(['pm2', 'kill'], process.cwd(), { environmentWith });
  }
}, 70_000);
