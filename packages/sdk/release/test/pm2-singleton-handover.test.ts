import { expect, test } from 'bun:test';
import path from 'node:path';
import { nestedTestFailure, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const tempRoot = temporaryRoots();
/*
 * A bot that polls with a token holds the one session the token allows; a second holder is refused
 * and the first is the one that matters. The fixture stands a lock file in for the session, so no
 * token is used and nothing outlives the run, and drives a real PM2 through the supervisor.
 */
test('native private PM2 replaces an exclusive holder only after a verified stop, and refuses when the stop cannot be proven', async () => {
  const PM2_HOME = await tempRoot.forSockets('pm2-singleton-handover-');
  const environmentWith = { PM2_HOME };
  try {
    const result = await runProcess(
      [
        'bun',
        'test',
        './packages/sdk/release/test/fixtures/pm2-singleton-handover.fixture.ts',
      ],
      path.resolve(devkitPackageRoot, '../..'),
      { environmentWith, timeoutMs: 170_000 },
    );
    if (result.exitCode !== 0) throw nestedTestFailure(result);
    expect(result.stderr).toContain('8 pass');
  } finally {
    await runProcess(['pm2', 'kill'], process.cwd(), { environmentWith });
  }
}, 180_000);
