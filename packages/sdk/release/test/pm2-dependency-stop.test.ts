import { expect, test } from 'bun:test';
import path from 'node:path';
import { nestedTestFailure, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const tempRoot = temporaryRoots();
test('native private PM2 proves dependent drain, retained target and stalled-worker refusal', async () => {
  const PM2_HOME = await tempRoot.forSockets('pm2-dependency-stop-');
  const environmentWith = { PM2_HOME };
  try {
    const result = await runProcess(
      [
        'bun',
        'test',
        './packages/sdk/release/test/fixtures/pm2-dependency-stop.fixture.ts',
      ],
      path.resolve(devkitPackageRoot, '../..'),
      { environmentWith, timeoutMs: 160_000 },
    );
    if (result.exitCode !== 0) throw nestedTestFailure(result);
    expect(result.stdout).toContain('NATIVE_PM2_DEPENDENCY_STOP_VERIFIED');
    console.log(
      result.stdout
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .join('\n'),
    );
  } finally {
    await runProcess(['pm2', 'kill'], process.cwd(), { environmentWith });
  }
}, 170_000);
