import { expect, test } from 'bun:test';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const tempRoot = temporaryRoots();

test('native PM2 starts an entry with top-level await from its declared interpreter', async () => {
  const home = await tempRoot.forSockets('pm2-top-level-await-');
  const environmentWith = { PM2_HOME: home };
  try {
    const { exitCode, stdout, stderr } = await runProcess(
      [
        'bun',
        'test',
        './packages/sdk/release/test/fixtures/pm2-top-level-await.fixture.ts',
      ],
      path.resolve(devkitPackageRoot, '../..'),
      { environmentWith, timeoutMs: 60_000 },
    );
    if (exitCode !== 0) throw new Error(`${stdout}\n${stderr}`);
    expect(`${stdout}${stderr}`).toContain('NATIVE_PM2_TOP_LEVEL_AWAIT_VERIFIED');
  } finally {
    await runProcess(['pm2', 'kill'], process.cwd(), { environmentWith });
  }
}, 70_000);
