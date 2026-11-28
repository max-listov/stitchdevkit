import { expect, test } from 'bun:test';
import path from 'node:path';
import { runProcess } from '../../../../test/fixtures/run-process.ts';

for (const fault of ['read', 'log', 'refusal-rm', 'outcome-rm', 'refusal-json']) {
  test(`resource cleanup retains primary after ${fault} and settles monitor/scope`, async () => {
    const {
      exitCode: exit,
      stdout: output,
      stderr: error,
    } = await runProcess(
      [
        process.execPath,
        path.join(import.meta.dir, 'fixtures/build-cleanup-fault.ts'),
        fault,
      ],
      process.cwd(),
    );
    expect({ exit, error }).toEqual({ exit: 0, error: '' });
    expect(output).toContain('cleanup-qualified');
  });
}
