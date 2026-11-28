import { expect, test } from 'bun:test';
import { runNodeLogRotate } from '../src/node/release/log-rotate-cli.ts';
import { baseProfile, stagedProfile } from './fixtures/node-profile-file.ts';

test('a node that declared no owned route logs rotates nothing and says so', async () => {
  const profileFile = await stagedProfile(baseProfile);
  const printed: string[] = [];
  expect(
    await runNodeLogRotate({
      args: [],
      profileFile,
      write: (value) => printed.push(value),
    }),
  ).toBe(0);
  expect(JSON.parse(printed[0] ?? '')).toEqual({
    schema: 'node-log-rotation/v1',
    status: 'not-owned',
    sources: [],
  });
});
