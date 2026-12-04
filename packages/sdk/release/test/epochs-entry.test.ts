import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { runReleaseProjectCommand } from 'stitchdevkit/release';
import {
  DEFAULT_EPOCH_WINDOW_LIMITS,
  describeAppRecord,
  type EpochWindowLimits,
  readEpochWindow,
} from 'stitchdevkit/release/epochs';

test('legacy deploy, engine and epoch CLI entrypoints are no longer exported publicly; runReleaseProjectCommand replaces them', async () => {
  expect(typeof runReleaseProjectCommand).toBe('function');
  const releaseEntry = await readFile(
    path.resolve(import.meta.dir, '../src/index.ts'),
    'utf8',
  );
  const epochsEntry = await readFile(
    path.resolve(import.meta.dir, '../src/epochs/index.ts'),
    'utf8',
  );
  expect(releaseEntry).not.toContain('runDeployCli');
  expect(releaseEntry).not.toContain('runReleaseEngineCli');
  expect(epochsEntry).not.toContain('runEpochCli');
  expect(epochsEntry).not.toContain('EpochCliInput');
});

test('the epochs entry exports the window and record readers a consumer accepts the parser by', async () => {
  const limits: EpochWindowLimits = { ...DEFAULT_EPOCH_WINDOW_LIMITS, maxMillis: 1_000 };
  expect(
    describeAppRecord(
      {
        text: '{"level":"error","msg":"boom","time":"2026-10-13T00:00:00Z"}',
        frame: undefined,
      },
      'out',
    ),
  ).toMatchObject({ severity: 'error' });
  const result = await readEpochWindow({
    epochStart: '2026-10-12T00:00:00Z',
    windowFrom: '2026-10-12T00:00:00Z',
    to: '2026-10-13T00:00:00Z',
    sources: [],
    limits,
  });
  expect(result.sources).toEqual([]);
});
