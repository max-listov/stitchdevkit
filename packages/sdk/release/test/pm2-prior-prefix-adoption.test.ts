import { expect, test } from 'bun:test';
import path from 'node:path';
import { nestedTestFailure, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { devkitPackageRoot } from '../../src/package-root.ts';

const roots = temporaryRoots();
test('PM2 disruptive activation adopts a prior-prefix predecessor with a published Wire service and stopTimeoutMs', async () => {
  const environmentWith = {
    PM2_HOME: await roots.forSockets('pm2-prior-prefix-'),
    PM2_KILL_SIGNAL: 'SIGINT',
  };
  const failures: unknown[] = [];
  try {
    const result = await runProcess(
      [
        process.execPath,
        'test',
        path.join(import.meta.dir, 'fixtures/pm2-prior-prefix-adoption.fixture.ts'),
      ],
      path.resolve(devkitPackageRoot, '../..'),
      { environmentWith, timeoutMs: 110000 },
    );
    if (result.exitCode !== 0) throw nestedTestFailure(result);
    expect(result.stderr).toContain('2 pass');
    expect(result.stderr).toContain('0 fail');
  } catch (error) {
    failures.push(error);
  } finally {
    const cleanup = await runProcess(['pm2', 'kill'], '/', { environmentWith });
    if (cleanup.exitCode !== 0) failures.push(new Error(cleanup.stderr));
  }
  if (failures.length)
    throw new AggregateError(
      failures,
      'PM2 prior-prefix adoption proof or private cleanup failed',
    );
}, 120000);
