import { describe, expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readEpochWindow } from '../src/epochs/window.ts';
import type {
  EpochSourceSpec,
  EpochWindowLimits,
} from '../src/epochs/window-contract.ts';
import { datedLogLine, LogSandbox, nginxAccessLine } from './fixtures/epoch-log-files.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
const USER = String.fromCodePoint(0x0441, 0x0435, 0x0440, 0x0433, 0x0435, 0x0439);

const tempRoot = temporaryRoots();
const sandbox = (): Promise<LogSandbox> => LogSandbox.create(tempRoot);

const EPOCH_START = '2026-10-01T00:00:00.000Z';
const WINDOW_FROM = '2026-10-04T00:00:00.000Z';
const TO = '2026-10-06T00:00:00.000Z';
const OLD = '2026-10-02T10:00:00.000Z';
const RECENT = '2026-10-05T10:00:00.000Z';
const MODIFIED = '2026-10-05T12:00:00.000Z';

function windowOf(
  sources: EpochSourceSpec[],
  limits?: Partial<EpochWindowLimits>,
  signal?: AbortSignal,
) {
  return readEpochWindow({
    epochStart: EPOCH_START,
    windowFrom: WINDOW_FROM,
    to: TO,
    sources,
    ...(limits ? { limits } : {}),
    ...(signal ? { signal } : {}),
  });
}

async function onlySource(
  sources: EpochSourceSpec[],
  limits?: Partial<EpochWindowLimits>,
) {
  const [source] = (await windowOf(sources, limits)).sources;
  if (!source) throw new Error('no source in the window result');
  return source;
}

describe('a signature is new only if the epoch had not seen it before the window', () => {
  test('old and new signatures, counts, first seen and last new', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      [
        datedLogLine(OLD, 'ERROR database timeout after 30 s'),
        datedLogLine('2026-10-02T11:00:00.000Z', 'info job 5 done'),
        datedLogLine('2026-10-04T08:00:00.000Z', 'ERROR database timeout after 31 s'),
        datedLogLine(RECENT, 'ERROR database timeout after 29 s'),
        datedLogLine('2026-10-05T11:00:00.000Z', 'WARN cache miss for key 9'),
        datedLogLine('2026-10-05T11:30:00.000Z', 'WARN cache miss for key 10'),
        datedLogLine('2026-10-05T11:45:00.000Z', 'WARN cache miss for key 11'),
      ].join(''),
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app-out', kind: 'app', files: [file] }]);
    expect(source.status).toBe('complete');
    expect(
      source.signatures.map((row) => [
        row.signature,
        row.isNew,
        row.countInWindow,
        row.countInEpoch,
      ]),
    ).toEqual([
      ['WARN cache miss for key <n>', true, 3, 3],
      ['ERROR database timeout after <n> s', false, 2, 3],
    ]);
    expect(source.firstSeenInEpoch).toBe(OLD);
    expect(source.lastNewSignatureAt).toBe('2026-10-05T11:00:00.000Z');
    expect(source.stats.recordsInEpoch).toBe(7);
    expect(source.stats.recordsInWindow).toBe(5);
    // The last warn-or-worse first appearance is 2026-10-05T11:00; the window ends 13 h later.
    expect(source.daysClean).toBe(0.5);
  });

  test('records after the window end and before the epoch are not counted', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      [
        datedLogLine('2026-09-30T23:59:59.000Z', 'ERROR before the epoch'),
        datedLogLine('2026-10-06T00:00:01.000Z', 'ERROR after the window'),
        datedLogLine(RECENT, 'ERROR inside'),
      ].join(''),
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app-out', kind: 'app', files: [file] }]);
    expect(source.signatures.map((row) => row.signature)).toEqual(['ERROR inside']);
  });

  test('a clean epoch counts its days from the epoch start', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      datedLogLine(RECENT, 'info all good'),
      MODIFIED,
    );
    const result = await windowOf([{ id: 'app-out', kind: 'app', files: [file] }]);
    expect(result.sources[0]?.daysClean).toBe(5);
    expect(result.daysClean).toBe(5);
  });
});

describe('both level forms and the allowlist, through the window', () => {
  test('string and numeric levels count as one severity and nothing else leaks', async () => {
    const box = await sandbox();
    const record = (fields: Record<string, unknown>) =>
      datedLogLine(RECENT, JSON.stringify({ msg: 'upstream failed', ...fields }));
    const file = await box.write(
      'out.log',
      [
        record({
          level: 'error',
          user: { email: 'anna@example.org', ip: '203.0.113.9' },
        }),
        record({ level: 50, session: 'sk9aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1' }),
      ].join(''),
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app-out', kind: 'app', files: [file] }]);
    expect(source.signatures).toHaveLength(1);
    expect(source.signatures[0]?.severity).toBe('error');
    expect(source.signatures[0]?.countInWindow).toBe(2);
    expect(JSON.stringify(source)).not.toMatch(/anna|203\.0\.113|sk9aB3/);
  });
});

describe('rotations are read in order, once', () => {
  test('a gzip rotation, a raw rotation and the live file make one stream', async () => {
    const box = await sandbox();
    const oldest = await box.write(
      'out__2026-10-02.log.gz',
      datedLogLine(OLD, 'ERROR old trouble'),
      '2026-10-03T00:00:00.000Z',
    );
    const middle = await box.write(
      'out__2026-10-03.log',
      datedLogLine('2026-10-03T12:00:00.000Z', 'ERROR middle trouble'),
      '2026-10-04T00:00:00.000Z',
    );
    const live = await box.write(
      'out.log',
      datedLogLine(RECENT, 'ERROR old trouble'),
      MODIFIED,
    );
    const beforeEpoch = await box.write(
      'out__2026-09-01.log.gz',
      datedLogLine('2026-09-01T00:00:00.000Z', 'ERROR ancient'),
      '2026-09-02T00:00:00.000Z',
    );
    const source = await onlySource([
      { id: 'app-out', kind: 'app', files: [live, beforeEpoch, middle, oldest] },
    ]);
    expect(source.status).toBe('complete');
    expect(source.stats.filesRead).toBe(3);
    expect(source.stats.filesSkippedBeforeEpoch).toBe(1);
    const old = source.signatures.find((row) => row.signature === 'ERROR old trouble');
    expect(old?.countInEpoch).toBe(2);
    expect(old?.firstAt).toBe(OLD);
  });

  test('a file whose name says error is the error stream', async () => {
    const box = await sandbox();
    const file = await box.write(
      'app-error.log',
      datedLogLine(RECENT, 'plain words'),
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app-err', kind: 'app', files: [file] }]);
    expect(source.signatures[0]).toMatchObject({ severity: 'warn', streams: ['err'] });
  });
});

describe('lines without a stamp', () => {
  test('independent records without stamps are counted as undated', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      [
        'stamp-less opening line\n',
        datedLogLine(RECENT, 'ERROR one'),
        'ERROR two without stamp\n',
      ].join(''),
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app-out', kind: 'app', files: [file] }]);
    expect(source.stats.untimestamped).toBe(2);
    expect(source.stats.recordsInEpoch).toBe(1);
  });
});

describe('a source that cannot be read is named, never zero', () => {
  test('a missing file makes the source unavailable with the file in the reason', async () => {
    const box = await sandbox();
    const source = await onlySource([
      { id: 'app-out', kind: 'app', files: [`${box.root}/vanished.log`] },
    ]);
    expect(source.status).toBe('unavailable');
    expect(source.reasons).toEqual([
      { code: 'file-unreadable', detail: 'vanished.log (ENOENT)' },
    ]);
    expect(source.daysClean).toBeNull();
    expect(source.firstSeenInEpoch).toBeNull();
  });

  test('no files at all is unavailable, not an empty clean source', async () => {
    const source = await onlySource([
      { id: 'nginx-error', kind: 'nginx-error', files: [] },
    ]);
    expect(source.status).toBe('unavailable');
    expect(source.reasons).toEqual([{ code: 'no-files' }]);
  });

  test('one readable file and one missing make the source partial', async () => {
    const box = await sandbox();
    const file = await box.write('out.log', datedLogLine(RECENT, 'ERROR x'), MODIFIED);
    const source = await onlySource([
      { id: 'app-out', kind: 'app', files: [file, `${box.root}/vanished.log.1`] },
    ]);
    expect(source.status).toBe('partial');
    expect(source.signatures).toHaveLength(1);
  });

  test('a file untouched since before the epoch is a measured zero', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      datedLogLine('2026-09-01T00:00:00.000Z', 'ERROR old'),
      '2026-09-02T00:00:00.000Z',
    );
    const source = await onlySource([{ id: 'app-out', kind: 'app', files: [file] }]);
    expect(source.status).toBe('complete');
    expect(source.signatures).toEqual([]);
    expect(source.stats.filesSkippedBeforeEpoch).toBe(1);
  });

  test('the overall daysClean is unknown while any source is not read in full, and names it', async () => {
    const box = await sandbox();
    const file = await box.write('out.log', datedLogLine(RECENT, 'ERROR x'), MODIFIED);
    const result = await windowOf([
      { id: 'gone', kind: 'app', files: [`${box.root}/vanished.log`] },
      { id: 'app-out', kind: 'app', files: [file] },
    ]);
    expect(result.sources.map((source) => source.status)).toEqual([
      'unavailable',
      'complete',
    ]);
    expect(result.daysClean).toBeNull();
    expect(result.daysCleanUnknown).toBe('not read in full: gone unavailable');
    expect(result.sources[1]?.daysClean).toBe(0.6);
  });

  test('with every source complete the overall daysClean is the smallest', async () => {
    const box = await sandbox();
    const quiet = await box.write(
      'quiet.log',
      datedLogLine(OLD, 'info started'),
      MODIFIED,
    );
    const noisy = await box.write('noisy.log', datedLogLine(RECENT, 'ERROR x'), MODIFIED);
    const result = await windowOf([
      { id: 'quiet', kind: 'app', files: [quiet] },
      { id: 'noisy', kind: 'app', files: [noisy] },
    ]);
    expect(result.daysClean).toBe(0.6);
    expect(result.daysCleanUnknown).toBeNull();
  });

  test('no declared source at all is unknown, not clean', async () => {
    const result = await windowOf([]);
    expect(result.daysClean).toBeNull();
    expect(result.daysCleanUnknown).toBe('no log source is declared');
  });
});

describe('the signature table has a cap that says so', () => {
  test('overflow is counted, named, and treated as possibly new', async () => {
    const box = await sandbox();
    const lines = Array.from({ length: 10 }, (_, index) =>
      datedLogLine(
        `2026-10-05T10:0${index}:00.000Z`,
        `ERROR failure kind ${'abcdefghij'[index]}`,
      ),
    );
    lines.push(datedLogLine('2026-10-05T17:00:00.000Z', 'ERROR yet another cause zz'));
    const file = await box.write('out.log', lines.join(''), MODIFIED);
    const source = await onlySource([{ id: 'app-out', kind: 'app', files: [file] }], {
      maxSignaturesPerSource: 3,
    });
    expect(source.status).toBe('partial');
    expect(source.signatures).toHaveLength(3);
    expect(source.overflow).toEqual({ records: 8, limit: 3 });
    expect(source.reasons.map((reason) => reason.code)).toEqual(['signature-overflow']);
    // The overflowed records may be new: the source cannot say how long it has been clean.
    expect(source.daysClean).toBeNull();
  });

  test('reported rows are cut to the limit and the rest are counted', async () => {
    const box = await sandbox();
    const lines = Array.from({ length: 6 }, (_, index) =>
      datedLogLine(RECENT, `ERROR cause ${'abcdef'[index]}`),
    );
    const file = await box.write('out.log', lines.join(''), MODIFIED);
    const source = await onlySource([{ id: 'app-out', kind: 'app', files: [file] }], {
      maxReportedRowsPerSource: 4,
    });
    expect(source.signatures).toHaveLength(4);
    expect(source.omittedSignatures).toBe(2);
  });
});

describe('budgets leave a named partial', () => {
  test('a byte budget', async () => {
    const box = await sandbox();
    const lines = Array.from({ length: 5000 }, (_, index) =>
      datedLogLine(RECENT, `INFO line ${index}`),
    );
    const file = await box.write('out.log', lines.join(''), MODIFIED);
    const source = await onlySource([{ id: 'app-out', kind: 'app', files: [file] }], {
      maxBytesPerSource: 70_000,
    });
    expect(source.status).toBe('partial');
    expect(source.reasons[0]?.code).toBe('byte-budget');
    expect(source.stats.bytesRead).toBeGreaterThanOrEqual(70_000);
    expect(source.stats.recordsInEpoch).toBeGreaterThan(0);
  });

  test('an abort before the first file makes the source unavailable, with the reason', async () => {
    const box = await sandbox();
    const file = await box.write('out.log', datedLogLine(RECENT, 'ERROR x'), MODIFIED);
    const result = await windowOf(
      [{ id: 'app-out', kind: 'app', files: [file] }],
      undefined,
      AbortSignal.abort(),
    );
    expect(result.sources[0]?.status).toBe('unavailable');
    expect(result.sources[0]?.reasons[0]?.code).toBe('budget-exhausted-before-start');
  });

  test('invalid instants are refused', async () => {
    await expect(
      readEpochWindow({
        epochStart: TO,
        windowFrom: WINDOW_FROM,
        to: EPOCH_START,
        sources: [],
      }),
    ).rejects.toThrow(RangeError);
  });
});

describe('nginx', () => {
  test('access: only 5xx count, per normalised route and status; no address survives', async () => {
    const box = await sandbox();
    const at = '05/Oct/2026:10:00:00';
    const file = await box.write(
      'access.log',
      [
        nginxAccessLine(at, 'GET /api/items/1 HTTP/1.1', 502, '198.51.100.1'),
        nginxAccessLine(at, 'GET /api/items/2?x=1 HTTP/1.1', 502, '198.51.100.2'),
        nginxAccessLine(at, 'POST /api/orders HTTP/1.1', 500),
        nginxAccessLine(at, 'GET /missing HTTP/1.1', 404),
        nginxAccessLine(at, 'GET / HTTP/1.1', 200),
        'not an access line\n',
      ].join(''),
      MODIFIED,
    );
    const source = await onlySource([
      { id: 'nginx-access', kind: 'nginx-access', files: [file] },
    ]);
    expect(
      source.serverErrors.map((row) => [row.status, row.route, row.countInWindow]),
    ).toEqual([
      [502, '/api/items/<id>', 2],
      [500, '/api/orders', 1],
    ]);
    expect(source.stats.recordsInWindow).toBe(5);
    expect(source.stats.unparsed).toBe(1);
    expect(source.status).toBe('partial');
    expect(source.daysClean).toBeNull();
    expect(JSON.stringify(source)).not.toMatch(/198\.51|203\.0/);
  });

  test('error log: the caller names the writer offset', async () => {
    const box = await sandbox();
    const file = await box.write(
      'error.log',
      '2026/10/05 17:00:00 [error] 1#1: *5 connect() failed (111: Connection refused), client: 203.0.113.7\n',
      MODIFIED,
    );
    const source = await onlySource(
      [{ id: 'nginx-error', kind: 'nginx-error', files: [file] }],
      { nginxErrorTimeZone: 'Asia/Novosibirsk' },
    );
    expect(source.signatures[0]?.firstAt).toBe('2026-10-05T10:00:00.000Z');
    expect(source.signatures[0]?.signature).toBe(
      'connect() failed (<n>: Connection refused), client: <ip>',
    );
  });
});

describe('what leaves the engine', () => {
  test('personal data in the log never reaches the serialised result', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      datedLogLine(
        RECENT,
        `ERROR cannot mail anna.kuznetsova@example.org from 203.0.113.55 / 2001:db8::7 with Bearer abcdefghijklmnopqrstuvwxyz0123456789 uid=${USER}-4411`,
      ),
      MODIFIED,
    );
    const result = await windowOf([{ id: 'app-out', kind: 'app', files: [file] }]);
    const serialised = JSON.stringify(result);
    for (const leak of [
      'anna.kuznetsova',
      'example.org',
      '203.0.113.55',
      '2001:db8',
      'abcdefghijklmnop',
    ]) {
      expect(serialised).not.toContain(leak);
    }
    expect(result.sources[0]?.signatures[0]?.signature).toBe(
      `ERROR cannot mail <email> from <ip> / <ip> with Bearer <secret> uid=${USER}-<n>`,
    );
  });

  test('signatures are ordered new first, then by count', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      [
        datedLogLine(OLD, 'ERROR old but loud'),
        datedLogLine(RECENT, 'ERROR old but loud'),
        datedLogLine(RECENT, 'ERROR old but loud'),
        datedLogLine(RECENT, 'ERROR fresh quiet'),
        datedLogLine(RECENT, 'ERROR fresh loud'),
        datedLogLine(RECENT, 'ERROR fresh loud'),
      ].join(''),
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app-out', kind: 'app', files: [file] }]);
    expect(source.signatures.map((row) => row.signature)).toEqual([
      'ERROR fresh loud',
      'ERROR fresh quiet',
      'ERROR old but loud',
    ]);
  });
});

describe('daysClean is asserted only from what was read and understood', () => {
  test('a read stopped by the byte budget is partial and does not read clean', async () => {
    const box = await sandbox();
    const old = await box.write(
      'a-old.log',
      datedLogLine(OLD, 'info heartbeat').repeat(200),
      '2026-10-03T00:00:00.000Z',
    );
    const fresh = await box.write(
      'a-new.log',
      datedLogLine(RECENT, 'ERROR brand new failure'),
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app', kind: 'app', files: [old, fresh] }], {
      maxBytesPerSource: 1000,
    });
    expect(source.status).toBe('partial');
    expect(source.reasons.map((reason) => reason.code)).toContain('byte-budget');
    expect(source.daysClean).toBeNull();
  });

  test('a text log without timestamps is partial for its severe records without a time', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      'Error: boom\nError: boom 2\nsomething\n',
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app', kind: 'app', files: [file] }]);
    expect(source.status).toBe('partial');
    expect(source.reasons).toEqual([
      { code: 'untimestamped-severe-records', detail: '2 of 3 records' },
    ]);
    expect(source.daysClean).toBeNull();
  });

  test('a custom nginx log_format is partial for its unparsed records', async () => {
    const box = await sandbox();
    const line = '1.2.3.4 [05/Oct/2026:10:00:00 +0000] "GET /x HTTP/1.1" 502 12\n';
    const file = await box.write('access.log', line.repeat(5), MODIFIED);
    const source = await onlySource([{ id: 'web', kind: 'nginx-access', files: [file] }]);
    expect(source.status).toBe('partial');
    expect(source.reasons).toEqual([
      { code: 'unparsed-records', detail: '5 of 5 records' },
    ]);
    expect(source.daysClean).toBeNull();
  });

  test('a file the declaration names but nobody could list keeps the source from being complete', async () => {
    const box = await sandbox();
    const file = await box.write('out.log', datedLogLine(RECENT, 'info ok'), MODIFIED);
    const source = await onlySource([
      { id: 'app', kind: 'app', files: [file], unlisted: ['is-symlink: err.log'] },
    ]);
    expect(source.status).toBe('partial');
    expect(source.reasons).toEqual([
      { code: 'not-listed', detail: 'is-symlink: err.log' },
    ]);
    expect(source.daysClean).toBeNull();
  });

  test('levels written after a timestamp or as level=… reset the clean count', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      [
        datedLogLine(RECENT, '2026-10-05 10:00:00 ERROR db down'),
        datedLogLine('2026-10-05T10:00:01.000Z', '[app] FATAL cannot connect'),
        datedLogLine('2026-10-05T10:00:02.000Z', 'ts=1 level=error msg=pool-exhausted'),
        datedLogLine('2026-10-05T10:00:03.000Z', 'an error is described here in passing'),
      ].join(''),
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app', kind: 'app', files: [file] }]);
    expect(source.signatures.map((row) => row.severity).sort()).toEqual([
      'error',
      'error',
      'fatal',
      'info',
    ]);
    expect(source.status).toBe('complete');
    expect(source.daysClean).toBe(0.6);
  });
});

const NGINX_CLOCK = '05/Oct/2026:10:00:00';

describe('a record without a time of its own never borrows one from another file', () => {
  const STDOUT_MODIFIED = '2026-10-03T00:00:00.000Z';
  const STDERR_MODIFIED = '2026-10-05T12:00:00.000Z';

  test('an undated stderr error is not dated by the last stdout line', async () => {
    const box = await sandbox();
    const out = await box.write(
      'out.log',
      datedLogLine(OLD, 'info heartbeat'),
      STDOUT_MODIFIED,
    );
    const err = await box.write('err.log', 'ERROR upstream gone\n', STDERR_MODIFIED);
    const source = await onlySource([{ id: 'app', kind: 'app', files: [out, err] }]);
    expect(source.stats.untimestamped).toBe(1);
    expect(source.status).toBe('partial');
    expect(source.daysClean).toBeNull();
    expect(source.firstSeenInEpoch).toBe(OLD);
    expect(source.signatures).toEqual([]);
  });

  test('walking the files in the other order gives the same answer', async () => {
    const box = await sandbox();
    const err = await box.write('err.log', 'ERROR upstream gone\n', STDOUT_MODIFIED);
    const out = await box.write(
      'out.log',
      datedLogLine(OLD, 'info heartbeat'),
      STDERR_MODIFIED,
    );
    const source = await onlySource([{ id: 'app', kind: 'app', files: [out, err] }]);
    expect(source.stats.untimestamped).toBe(1);
    expect(source.status).toBe('partial');
    expect(source.daysClean).toBeNull();
  });

  test('the same stderr read alone is the control: partial, no number', async () => {
    const box = await sandbox();
    const err = await box.write('err.log', 'ERROR upstream gone\n', STDERR_MODIFIED);
    const source = await onlySource([{ id: 'app', kind: 'app', files: [err] }]);
    expect(source.stats.untimestamped).toBe(1);
    expect(source.status).toBe('partial');
    expect(source.daysClean).toBeNull();
  });

  test('a stack under a dated error keeps the time of its record', async () => {
    const box = await sandbox();
    const file = await box.write(
      'err.log',
      [
        datedLogLine(RECENT, 'Error: boom'),
        '    at handler (/srv/app/handler.js:10:5)\n',
        '    at run (/srv/app/run.js:4:2)\n',
      ].join(''),
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app', kind: 'app', files: [file] }]);
    expect(source.stats.untimestamped).toBe(0);
    expect(source.status).toBe('complete');
    expect(source.signatures[0]?.firstAt).toBe(RECENT);
  });

  test('an independent undated warning has unknown time even between dated records', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      [
        datedLogLine(RECENT, 'info before'),
        'WARN cache is cold\n',
        datedLogLine('2026-10-05T11:00:00.000Z', 'info after'),
      ].join(''),
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app', kind: 'app', files: [file] }]);
    expect(source.stats.untimestamped).toBe(1);
    expect(source.stats.recordsInEpoch).toBe(2);
    expect(source.status).toBe('partial');
    expect(source.daysClean).toBeNull();
    expect(source.reasons).toContainEqual({
      code: 'untimestamped-severe-records',
      detail: '1 of 3 records',
    });
  });

  test('an undated error inside one window cannot claim the lower bound as its exact time', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      `${datedLogLine(OLD, 'info before')}ERROR late\n`,
      MODIFIED,
    );
    const result = await readEpochWindow({
      epochStart: EPOCH_START,
      windowFrom: EPOCH_START,
      to: TO,
      sources: [{ id: 'app', kind: 'app', files: [file] }],
    });
    expect(result.sources[0]?.status).toBe('partial');
    expect(result.sources[0]?.daysClean).toBeNull();
    expect(result.daysClean).toBeNull();
  });

  test('an undated line whose interval crosses the epoch start has no time', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      [
        datedLogLine('2026-09-30T23:00:00.000Z', 'info before the epoch'),
        'ERROR late\n',
      ].join(''),
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app', kind: 'app', files: [file] }]);
    expect(source.stats.untimestamped).toBe(1);
    expect(source.status).toBe('partial');
    expect(source.daysClean).toBeNull();
  });

  test('an undated line whose interval crosses the window start has no time', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      [datedLogLine('2026-10-03T23:00:00.000Z', 'info before'), 'ERROR late\n'].join(''),
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app', kind: 'app', files: [file] }]);
    expect(source.stats.untimestamped).toBe(1);
    expect(source.status).toBe('partial');
  });
});

describe('a record the reader lost is not an error-free record', () => {
  const nginxOk = nginxAccessLine(NGINX_CLOCK, 'GET /ok HTTP/1.1', 200);

  test('three good access lines and one that matches no shape are partial', async () => {
    const box = await sandbox();
    const file = await box.write(
      'access.log',
      `${nginxOk.repeat(3)}scanner garbage\n`,
      MODIFIED,
    );
    const source = await onlySource([{ id: 'web', kind: 'nginx-access', files: [file] }]);
    expect(source.status).toBe('partial');
    expect(source.stats.unparsed).toBe(1);
    expect(source.reasons).toEqual([
      { code: 'unparsed-records', detail: '1 of 4 records' },
    ]);
    expect(source.daysClean).toBeNull();
  });

  test('an error line over the line limit is partial, not zero errors', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      datedLogLine(RECENT, 'info fine') +
        datedLogLine(RECENT, `ERROR ${'x'.repeat(1000)}`),
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app', kind: 'app', files: [file] }], {
      maxLineBytes: 100,
    });
    expect(source.status).toBe('partial');
    expect(source.stats.oversizedLines).toBe(1);
    expect(source.reasons).toEqual([
      { code: 'oversized-lines', detail: '1 line(s) over 100 bytes' },
    ]);
    expect(source.daysClean).toBeNull();
  });

  test('an info line without a time among dated lines is noise: the source stays complete', async () => {
    const box = await sandbox();
    const file = await box.write(
      'out.log',
      [
        datedLogLine('2026-09-30T23:00:00.000Z', 'info before the epoch'),
        'info heartbeat\n',
        datedLogLine(RECENT, 'info after'),
      ].join(''),
      MODIFIED,
    );
    const source = await onlySource([{ id: 'app', kind: 'app', files: [file] }]);
    expect(source.stats.untimestamped).toBe(1);
    expect(source.status).toBe('complete');
    expect(source.reasons).toEqual([]);
    expect(source.daysClean).toBe(5);
  });

  test('the control without unknown or long lines is complete with a measured number', async () => {
    const box = await sandbox();
    const web = await box.write('access.log', nginxOk.repeat(3), MODIFIED);
    const app = await box.write(
      'out.log',
      datedLogLine(RECENT, 'info fine') + datedLogLine(RECENT, 'ERROR short'),
      MODIFIED,
    );
    const result = await windowOf(
      [
        { id: 'web', kind: 'nginx-access', files: [web] },
        { id: 'app', kind: 'app', files: [app] },
      ],
      { maxLineBytes: 100 },
    );
    expect(result.sources.map((source) => source.status)).toEqual([
      'complete',
      'complete',
    ]);
    expect(result.sources[0]?.daysClean).toBe(5);
    expect(result.sources[1]?.daysClean).toBe(0.6);
  });

  test('an impossible nginx date marks the source partial instead of rolling into March, while a real Feb 28 503 lands in its window', async () => {
    const box = await sandbox();
    const rolledAccess = await box.write(
      'rolled-access.log',
      '203.0.113.7 - - [31/Feb/2026:10:00:00 +0000] "GET /api/orders HTTP/1.1" 503 10 "-" "ua"\n',
      '2026-03-04T00:00:00.000Z',
    );
    const marchResult = await readEpochWindow({
      epochStart: '2026-03-01T00:00:00.000Z',
      windowFrom: '2026-03-01T00:00:00.000Z',
      to: '2026-03-05T00:00:00.000Z',
      sources: [{ id: 'web', kind: 'nginx-access', files: [rolledAccess] }],
    });
    expect(marchResult.sources[0]?.status).toBe('partial');
    expect(marchResult.sources[0]?.stats.unparsed).toBe(1);
    expect(marchResult.sources[0]?.serverErrors).toEqual([]);
    expect(marchResult.daysClean).toBeNull();

    const realAccess = await box.write(
      'feb-access.log',
      '203.0.113.7 - - [28/Feb/2026:10:00:00 +0000] "GET /api/orders HTTP/1.1" 503 10 "-" "ua"\n',
      '2026-02-28T12:00:00.000Z',
    );
    const febResult = await readEpochWindow({
      epochStart: '2026-02-25T00:00:00.000Z',
      windowFrom: '2026-02-27T00:00:00.000Z',
      to: '2026-03-01T00:00:00.000Z',
      sources: [{ id: 'web', kind: 'nginx-access', files: [realAccess] }],
    });
    expect(febResult.sources[0]?.status).toBe('complete');
    expect(febResult.sources[0]?.serverErrors).toEqual([
      {
        status: 503,
        route: '/api/orders',
        countInWindow: 1,
        firstAt: '2026-02-28T10:00:00.000Z',
        lastAt: '2026-02-28T10:00:00.000Z',
      },
    ]);
  });
});
