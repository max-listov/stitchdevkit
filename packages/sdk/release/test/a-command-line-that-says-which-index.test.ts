import { describe, expect, test } from 'bun:test';
import { formatCommand } from '../src/engine/command.ts';

/*
 * argv is the half of a git invocation that does not decide where it writes.
 * `git add --all` stages into whichever index `GIT_INDEX_FILE` names, and the
 * printed line was identical in both cases — which is how a careful reader of a
 * release log concluded that the engine fills the operator's review buffer, and
 * filed it. The mechanism was right; the line was not enough to tell.
 */
describe('a command line says which index it writes', () => {
  test('an index outside the repository is named on the echoed line', () => {
    expect(
      formatCommand({
        command: 'git',
        args: ['add', '--all'],
        cwd: '/repo',
        env: { GIT_INDEX_FILE: '/tmp/devkit-snapshot-x/owner-index' },
      }),
    ).toBe('git add --all [index: /tmp/devkit-snapshot-x/owner-index]');
  });

  test('a command that names no index prints exactly what it runs', () => {
    expect(
      formatCommand({ command: 'git', args: ['status', '--porcelain'], cwd: '/repo' }),
    ).toBe('git status --porcelain');
  });

  test('the annotation does not disturb the arguments it follows', () => {
    const withIndex = formatCommand({
      command: 'git',
      args: ['write-tree'],
      cwd: '/repo',
      env: { GIT_INDEX_FILE: '/tmp/i' },
    });
    expect(withIndex.startsWith('git write-tree')).toBeTrue();
    expect(withIndex).toContain('[index: /tmp/i]');
  });
});
