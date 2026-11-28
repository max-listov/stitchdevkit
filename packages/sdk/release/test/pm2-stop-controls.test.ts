import { expect, test } from 'bun:test';
import path from 'node:path';
import { runCoveredFixture } from '../../../../test/fixtures/covered-fixture.ts';
import { nestedTestFailure } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const temporaryRoot = temporaryRoots();
test('fixed PM2 provider refusals preserve exact identity and the dependent wave', async () => {
  const PM2_HOME = await temporaryRoot.forSockets('pm2-stop-controls-');
  const result = await runCoveredFixture(
    'packages/sdk/release/test/fixtures/pm2-stop-controls.fixture.ts',
    path.resolve(devkitPackageRoot, '../..'),
    { environmentWith: { PM2_HOME } },
  );
  if (result.exitCode !== 0) throw nestedTestFailure(result);
  expect(result.stderr).toContain('9 pass');
}, 60000);
