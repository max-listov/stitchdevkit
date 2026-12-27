import { expect, test } from 'bun:test';
import { unfinishedRollback } from '../src/cli/rollback.ts';

const TARGET = 'a'.repeat(40);
const OTHER = 'b'.repeat(40);

test('a rollback whose cleanup stopped is told apart from one that did not happen', () => {
  const detail = 'Release cleanup partial: release-a: dirty content';
  const stopped = { detail, stage: 'cleanup', targetSha: TARGET, servingSha: TARGET };
  expect(unfinishedRollback(stopped)).toEqual({
    code: 'rollback-cleanup-incomplete',
    reason: `aaaaaaa is active and verified, and older releases were not all removed. ${detail}`,
  });
  /* Another stage, another release serving, or an attempt nobody could read: it did not happen. */
  for (const other of [
    { ...stopped, stage: 'activate' },
    { ...stopped, servingSha: OTHER },
    { ...stopped, servingSha: null },
    { ...stopped, stage: null },
  ])
    expect(unfinishedRollback(other)).toEqual({
      code: 'rollback-failed',
      reason: detail,
    });
});
