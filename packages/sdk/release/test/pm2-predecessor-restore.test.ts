import { expect, test } from 'bun:test';
import path from 'node:path';
import { nestedTestFailure, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const temp = temporaryRoots();
test('native predecessor restore fences new processes, readiness and provider replacement', async () => {
  const environmentWith = {
    PM2_HOME: await temp.forSockets('pm2-restore-'),
    PM2_KILL_SIGNAL: 'SIGINT',
  };
  try {
    const result = await runProcess(
      [
        process.execPath,
        'test',
        './packages/sdk/release/test/fixtures/pm2-predecessor-restore.fixture.ts',
      ],
      path.resolve(devkitPackageRoot, '../..'),
      { environmentWith, timeoutMs: 90000 },
    );
    if (result.exitCode !== 0) throw nestedTestFailure(result);
    expect(result.stderr).toContain('5 pass');
  } finally {
    await runProcess(['pm2', 'kill'], process.cwd(), { environmentWith });
  }
}, 100000);
