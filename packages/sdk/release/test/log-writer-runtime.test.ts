import { expect, test } from 'bun:test';
import { constants } from 'node:fs';
import { link, open } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { OwnedLogSourceSchema } from '../src/contract/owned-log.ts';
import {
  inspectRouteLogWriters,
  prepareRouteLogSources,
} from '../src/node/route/route-log-writer.ts';

const tempRoot = temporaryRoots();

test('native runtime proof requires a write descriptor in an explicit owner process', async () => {
  const root = await tempRoot('native-log-writer-');
  const source = OwnedLogSourceSchema.parse({
    sourceId: 'runtime-example',
    kind: 'runtime-combined',
    scope: 'project',
    owner: 'node-owned',
    writerId: 'runtime-writer',
    file: path.join(root, 'runtime.log'),
    format: 'native-timestamp',
    semanticRevision: 'runtime-v1',
    resetCapability: 'preserve-inode',
    retentionSeconds: 86400,
    maxGenerations: 8,
    maxBytes: 1048576,
    mode: 0o640,
    uid: process.getuid?.() ?? 0,
    gid: process.getgid?.() ?? 0,
  });
  await prepareRouteLogSources([source], { logRoot: root });
  const inspect = (writerPids: number[]) =>
    inspectRouteLogWriters({
      sources: [source],
      inventorySha256: 'a'.repeat(64),
      capturedAt: '2026-01-01T00:00:00.000Z',
      writerPids,
    });
  const reader = await open(source.file, constants.O_RDONLY);
  try {
    expect((await inspect([process.pid])).status).toBe('unresolved');
  } finally {
    await reader.close();
  }
  const writer = await open(source.file, constants.O_WRONLY | constants.O_APPEND);
  try {
    await writer.write('actual runtime measurement\n');
    const proof = await inspect([process.pid]);
    expect(proof.status).toBe('verified');
    expect(proof.sources[0]?.bytes).toBeGreaterThan(0);
    expect((await inspect([])).status).toBe('unresolved');
    await expect(inspect([-1])).rejects.toThrow('invalid explicit writer');
    await expect(
      inspectRouteLogWriters({
        sources: [source],
        inventorySha256: 'a'.repeat(64),
        capturedAt: '2026-01-01T00:00:00.000Z',
        writerPids: [process.pid],
        signal: AbortSignal.abort(),
      }),
    ).rejects.toThrow();
  } finally {
    await writer.close();
  }
  expect((await inspect([process.pid])).status).toBe('unresolved');
  await link(source.file, path.join(root, 'foreign-alias.log'));
  await expect(prepareRouteLogSources([source], { logRoot: root })).rejects.toThrow(
    'exclusive regular file',
  );
  expect(
    (await inspect([process.pid])).reasons.some((reason) =>
      reason.startsWith('writer-unavailable'),
    ),
  ).toBe(true);
  await expect(
    inspectRouteLogWriters({
      sources: [source],
      inventorySha256: 'a'.repeat(64),
      capturedAt: '2026-01-01T00:00:00.000Z',
      writerPids: [],
      timeoutMs: Number.NaN,
    }),
  ).rejects.toThrow('invalid writer inventory deadline');
});
