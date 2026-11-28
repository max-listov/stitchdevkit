import { expect, test } from 'bun:test';
import path from 'node:path';
import { nestedTestFailure, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const temporaryRoot = temporaryRoots();

test('native exit 1 preserves partial PM2 state and refuses a repeated predecessor recovery', async () => {
  const PM2_HOME = await temporaryRoot.forSockets('pm2-forward-refusal-');
  const environmentWith = { PM2_HOME };
  const failures: unknown[] = [];
  try {
    const result = await runProcess(
      [
        process.execPath,
        'test',
        path.join(import.meta.dir, 'fixtures/pm2-forward-refusal.fixture.ts'),
      ],
      import.meta.dir,
      { environmentWith, timeoutMs: 65000 },
    );
    if (result.exitCode !== 0) throw nestedTestFailure(result);
    expect(result.stdout).toContain('NATIVE_PM2_EXIT_1_PARTIAL_RECOVERY_VERIFIED');
  } catch (error) {
    failures.push(error);
  }
  try {
    const stopped = await runProcess(['pm2', 'kill'], process.cwd(), {
      environmentWith,
    });
    if (stopped.exitCode !== 0)
      throw new Error(`Private PM2 cleanup failed: ${stopped.stdout}\n${stopped.stderr}`);
  } catch (error) {
    failures.push(error);
  }
  if (failures.length > 0)
    throw new AggregateError(failures, 'Native PM2 regression or cleanup failed');
}, 75000);
