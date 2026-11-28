import { expect } from 'bun:test';
import path from 'node:path';
import { nativeScopeCommand } from '../../../../test/fixtures/linux-cgroup.ts';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { nestedTestFailure, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const test = testRequiring(missingFrom(needs.linux(), needs.root()));

const roots = temporaryRoots();
test('PM2 Wire partial publication, maintenance and initial recovery preserve ownership', async () => {
  const environmentWith = {
    PM2_HOME: await roots.forSockets('pm2-wire-recovery-'),
    PM2_KILL_SIGNAL: 'SIGINT',
  };
  const failures: unknown[] = [];
  try {
    const result = await runProcess(
      await nativeScopeCommand(
        [
          process.execPath,
          'test',
          path.join(import.meta.dir, 'fixtures/pm2-wire-recovery.fixture.ts'),
        ],
        environmentWith.PM2_HOME,
      ),
      path.resolve(devkitPackageRoot, '../..'),
      { environmentWith, timeoutMs: 110000 },
    );
    if (result.exitCode !== 0) throw nestedTestFailure(result);
    expect(result.stderr).toContain('3 pass');
  } catch (error) {
    failures.push(error);
  } finally {
    const result = await runProcess(['pm2', 'kill'], '/', { environmentWith });
    if (result.exitCode !== 0) failures.push(new Error(result.stderr));
  }
  if (failures.length)
    throw new AggregateError(failures, 'PM2 Wire recovery or cleanup failed');
}, 120000);
