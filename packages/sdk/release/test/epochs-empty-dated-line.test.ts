import { expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { describeAppRecord } from '../src/epochs/app-line.ts';
import { readEpochWindow } from '../src/epochs/window.ts';
import { datedLogLine, LogSandbox } from './fixtures/epoch-log-files.ts';

const tempRoot = temporaryRoots();
const empty = '2026-10-07T10:06:10.652+00:00: ';

test('a dated empty body is understood, but an invalid or undated blank is not', () => {
  expect(describeAppRecord({ text: empty, frame: undefined }, 'err')).toEqual({
    at: Date.parse('2026-10-07T10:06:10.652Z'),
    empty: true,
  });
  expect(describeAppRecord({ text: ' ', frame: undefined }, 'out')).toBeUndefined();
  expect(
    describeAppRecord({ text: '2026-99-07T10:06:10.652Z: ', frame: undefined }, 'out'),
  ).toBeUndefined();
  expect(
    describeAppRecord({ text: empty, frame: 'at worker.ts:1' }, 'out'),
  ).toBeUndefined();
});

test('empty dated records are filtered by their date and never count as errors or signatures', async () => {
  const box = await LogSandbox.create(tempRoot);
  const file = await box.write(
    'api-error.log',
    [
      empty,
      empty,
      datedLogLine('2026-10-07T10:06:55.000Z', ''),
      datedLogLine('2026-10-07T10:07:05.000Z', ''),
      datedLogLine('2026-10-07T10:06:56.000Z', 'ERROR real failure'),
    ].join('\n'),
    '2026-10-07T10:08:00.000Z',
  );
  const result = await readEpochWindow({
    epochStart: '2026-10-07T10:06:50.686Z',
    windowFrom: '2026-10-07T10:06:54.000Z',
    to: '2026-10-07T10:07:00.000Z',
    sources: [{ id: 'api', kind: 'app', files: [file] }],
  });
  expect(result.sources[0]?.status).toBe('complete');
  expect(result.sources[0]?.stats).toMatchObject({
    unparsed: 0,
    untimestamped: 0,
    recordsInEpoch: 2,
    recordsInWindow: 2,
  });
  expect(result.sources[0]?.signatures).toHaveLength(1);
  expect(result.sources[0]?.signatures[0]).toMatchObject({
    severity: 'error',
    countInWindow: 1,
  });
});

test('unsupported meaningful records, undated severe records and oversized lines still create gaps', async () => {
  const box = await LogSandbox.create(tempRoot);
  const file = await box.write(
    'api-error.log',
    `${empty}\nERROR undated failure\n${'x'.repeat(5000)}\n`,
    '2026-10-07T10:08:00.000Z',
  );
  const unknown = await box.write(
    'nginx.log',
    'unsupported meaningful custom format\n',
    '2026-10-07T10:08:00.000Z',
  );
  const result = await readEpochWindow({
    epochStart: '2026-10-07T10:00:00.000Z',
    windowFrom: '2026-10-07T10:06:00.000Z',
    to: '2026-10-07T10:07:00.000Z',
    limits: { maxLineBytes: 1024 },
    sources: [
      { id: 'api', kind: 'app', files: [file] },
      { id: 'nginx', kind: 'nginx-access', files: [unknown] },
    ],
  });
  expect(result.sources[0]?.status).toBe('partial');
  expect(result.sources[0]?.reasons.map((reason) => reason.code)).toContain(
    'untimestamped-severe-records',
  );
  expect(result.sources[0]?.reasons.map((reason) => reason.code)).toContain(
    'oversized-lines',
  );
  expect(result.sources[1]?.reasons.map((reason) => reason.code)).toContain(
    'unparsed-records',
  );
});
