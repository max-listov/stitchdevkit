import { expect, test } from 'bun:test';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { gcIntentsRootOf } from '../src/engine/layout.ts';
import { runNodeReleaseGcStatus } from '../src/node/release/gc-status-cli.ts';

const tempRoot = temporaryRoots();

test('reports a runtime root that has never collected as zero in every state', async () => {
  const root = await tempRoot('gc-status-');
  const printed: string[] = [];
  expect(
    await runNodeReleaseGcStatus({
      args: ['--runtime-root', root],
      write: (value) => printed.push(value),
    }),
  ).toBe(0);
  expect(JSON.parse(printed[0] ?? '')).toEqual({
    schema: 'node-release-gc-status/v1',
    roots: [
      {
        runtimeRoot: root,
        status: {
          schema: 'release-gc-status/v1',
          counts: {
            pending: 0,
            running: 0,
            completed: 0,
            deferred: 0,
            failed: 0,
            abandoned: 0,
          },
          latest: [],
        },
      },
    ],
  });
});

test('an intents directory with nothing in it reads the same as none', async () => {
  const root = await tempRoot('gc-status-empty-');
  await mkdir(gcIntentsRootOf(root), { recursive: true });
  const printed: string[] = [];
  await runNodeReleaseGcStatus({
    args: ['--runtime-root', root],
    write: (value) => printed.push(value),
  });
  expect(JSON.parse(printed[0] ?? '').roots[0].status.latest).toEqual([]);
  expect(path.basename(gcIntentsRootOf(root))).toBe('intents');
});
