import { expect, test } from 'bun:test';
import {
  DEFAULT_EPOCH_WINDOW_LIMITS,
  describeAppRecord,
  type EpochWindowLimits,
  readEpochWindow,
  runEpochCli,
} from 'stitchdevkit/release/epochs';

test('the epochs entry exports the repository CLI', () => {
  expect(typeof runEpochCli).toBe('function');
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
