import { describe, expect, test } from 'bun:test';
import path from 'node:path';
import { runProcess, spawnUnderTest } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';

const tempRoot = temporaryRoots();

describe('release lock', () => {
  test('waits for a bounded interval and becomes available', async () => {
    const root = await tempRoot('release-lock-');
    const lock = path.join(root, 'release.lock');
    const holder = spawnUnderTest(
      [
        'bash',
        '-c',
        'exec 9>"$1"; flock --exclusive 9; echo locked; sleep 0.3',
        'lock-holder',
        lock,
      ],
      { stdout: 'pipe' },
    );
    const reader = holder.stdout.getReader();
    const acquired = await reader.read();
    expect(new TextDecoder().decode(acquired.value)).toContain('locked');

    const blocked = await runProcess(
      ['flock', '--exclusive', '--wait', '0.05', lock, 'true'],
      process.cwd(),
    );
    expect(blocked.exitCode).not.toBe(0);
    expect(await holder.exited).toBe(0);

    const available = await runProcess(
      ['flock', '--exclusive', '--wait', '0.05', lock, 'true'],
      process.cwd(),
    );
    expect(available.exitCode).toBe(0);
  });
});
