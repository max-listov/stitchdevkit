import { expect, test } from 'bun:test';
import path from 'node:path';
import { nestedTestFailure, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const temp = temporaryRoots();

test('native PM2 Old → Fixed → Next retirement is isolated from every shared supervisor', async () => {
  const PM2_HOME = await temp.forSockets('pm2-stop-policy-retirement-');
  const environmentWith = { PM2_HOME };
  const failures: unknown[] = [];
  try {
    const result = await runProcess(
      [
        process.execPath,
        'test',
        path.join(
          import.meta.dir,
          'fixtures/pm2-stop-policy-retirement-native.fixture.ts',
        ),
      ],
      import.meta.dir,
      { environmentWith, timeoutMs: 80000 },
    );
    if (result.exitCode !== 0) throw nestedTestFailure(result);
    expect(result.stdout).toContain('"nativePm2Retirement":true');
    expect(result.stdout).toContain('"oldResurrectionRefused":true');
    expect(result.stdout).toContain('"undeclaredEnvironmentClean":true');
    console.log(
      result.stdout
        .split('\n')
        .filter((line) => line.startsWith('{'))
        .join('\n'),
    );
  } catch (cause) {
    failures.push(cause);
  }
  try {
    const stopped = await runProcess(['pm2', 'kill'], process.cwd(), {
      environmentWith,
    });
    if (stopped.exitCode !== 0)
      throw new Error(`Private PM2 cleanup failed: ${stopped.stdout}\n${stopped.stderr}`);
  } catch (cause) {
    failures.push(cause);
  }
  if (failures.length > 0)
    throw new AggregateError(failures, 'Native PM2 retirement or cleanup failed');
}, 90000);
