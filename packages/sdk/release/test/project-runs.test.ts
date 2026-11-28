import { describe, expect, test } from 'bun:test';
import {
  readLinuxProcessIdentity,
  stopOwnedProjectRun,
} from '../src/run/project/project-run-process.ts';
import { runProjectRunChild } from '../src/run/project/project-runner.ts';

describe('the fixed project runner is not caller-authored shell', () => {
  test('the fixed runner refuses an invocation without an owner manifest', async () => {
    await expect(runProjectRunChild(undefined)).rejects.toThrow(
      'project-run-manifest-required',
    );
  });

  test('a reused PID is not signalled', async () => {
    const identity = await readLinuxProcessIdentity(process.pid);
    if (!identity) throw new Error('the test process has a Linux birth identity');
    expect(
      await stopOwnedProjectRun({ identity: { ...identity, birth: '0' }, timeoutMs: 10 }),
    ).toBe('owner-lost');
    process.kill(process.pid, 0);
  });
});
