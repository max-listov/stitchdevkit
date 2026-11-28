import { expect, test } from 'bun:test';
import { runStitchkitLatestLane } from '../scripts/stitchkit-latest-lane.ts';

test('an application version always exercises update without changing the tool pin', async () => {
  const calls: Array<{ stitchkit?: string; suiteUpdate?: boolean }> = [];
  const verdict = await runStitchkitLatestLane({
    root: '/repo',
    version: '0.108.3',
    smoke: async (_root, options) => {
      calls.push(options ?? {});
    },
  });
  expect(calls).toEqual([{ stitchkit: '0.108.3', suiteUpdate: true }]);
  expect(verdict.ok).toBe(true);
  expect(verdict.line).toContain('application StitchKit 0.108.3');
  expect(verdict.line).toContain('packaged consumer and update verified independently');
});

test('a future application version still exercises update and failures name the failing boundary', async () => {
  const green = await runStitchkitLatestLane({
    root: '/repo',
    version: '1.0.0',
    smoke: async (_root, options) => {
      expect(options?.suiteUpdate).toBe(true);
    },
  });
  expect(green.ok).toBe(true);
  expect(green.line).toContain('application StitchKit 1.0.0');

  const red = await runStitchkitLatestLane({
    root: '/repo',
    version: '0.109.0',
    smoke: async () => {
      throw new Error('consumer typecheck failed');
    },
  });
  expect(red.ok).toBe(false);
  expect(red.line).toContain('application StitchKit 0.109.0, DevKit StitchKit');
  expect(red.line).toContain('consumer typecheck failed');
});
