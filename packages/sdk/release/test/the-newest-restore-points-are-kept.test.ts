import { expect, test } from 'bun:test';
import { staleRestorePoints } from '../src/engine/stages/migrate.ts';

const point = (commit: string, takenAt: number) =>
  `${commit.repeat(40)}-${takenAt}.restore-point`;

test('the restore points that go are the oldest, whatever their commits are called', () => {
  const newest = point('0', 4_000);
  const entries = [point('f', 1_000), newest, point('a', 3_000), point('c', 2_000)];
  expect(staleRestorePoints(entries, 2)).toEqual([point('f', 1_000), point('c', 2_000)]);
  expect(staleRestorePoints(entries, 4)).toEqual([]);
  /* The copy this release has just taken stays, whatever the retention says. */
  expect(staleRestorePoints(entries, 0)).not.toContain(newest);
  /* What somebody else put there is not a restore point of the release. */
  expect(staleRestorePoints(['notes.txt', 'mine.restore-point', newest], 1)).toEqual([]);
});
