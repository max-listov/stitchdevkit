import { describe, expect, test } from 'bun:test';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import {
  inventoryLogFiles,
  LogFileError,
  type LogRecord,
  newReadTally,
  type ReadableLogFile,
  ReadBudget,
  readRecords,
} from '../src/epochs/log-reader.ts';
import { LogSandbox } from './fixtures/epoch-log-files.ts';

/* Non-Latin samples are built from code points, so this file itself speaks English. */
const SECOND_LINE = String.fromCodePoint(
  0x0432,
  0x0442,
  0x043e,
  0x0440,
  0x0430,
  0x044f,
  0x20,
  0x0441,
  0x0442,
  0x0440,
  0x043e,
  0x043a,
  0x0430,
);
const LINE_NUMBER = String.fromCodePoint(
  0x0441,
  0x0442,
  0x0440,
  0x043e,
  0x043a,
  0x0430,
  0x20,
  0x043d,
  0x043e,
  0x043c,
  0x0435,
  0x0440,
);
const HEDGEHOG = String.fromCodePoint(0x0451, 0x0436, 0x0438, 0x043a);

const tempRoot = temporaryRoots();
const sandbox = (): Promise<LogSandbox> => LogSandbox.create(tempRoot);

const NOW = '2026-10-05T00:00:00.000Z';
const roomy = (signal?: AbortSignal) =>
  new ReadBudget(2 ** 40, 60_000, 64 * 1024, signal);

async function recordsOf(file: ReadableLogFile, budget = roomy()) {
  const tally = newReadTally();
  const records: LogRecord[] = [];
  for await (const record of readRecords(file, budget, tally)) records.push(record);
  return { records, tally };
}

async function fileOf(box: LogSandbox, name: string, content: string, modified = NOW) {
  const written = await box.write(name, content, modified);
  const inventory = await inventoryLogFiles([written], 0);
  const [file] = inventory.files;
  if (!file) throw new Error(`no inventory for ${name}`);
  return file;
}

async function failureOf(attempt: () => Promise<unknown>): Promise<LogFileError> {
  try {
    await attempt();
  } catch (error) {
    if (error instanceof LogFileError) return error;
    throw error;
  }
  throw new Error('expected a LogFileError');
}

describe('records stream out of raw and gzip files alike', () => {
  const text = `first line\n${SECOND_LINE}\nlast line without newline`;
  const expected = ['first line', SECOND_LINE, 'last line without newline'];

  test('raw', async () => {
    const box = await sandbox();
    const { records } = await recordsOf(await fileOf(box, 'a.log', text));
    expect(records.map((record) => record.text)).toEqual(expected);
  });

  test('gzip', async () => {
    const box = await sandbox();
    const { records } = await recordsOf(await fileOf(box, 'a.log.1.gz', text));
    expect(records.map((record) => record.text)).toEqual(expected);
  });

  test('a multi-byte character straddling a chunk boundary survives', async () => {
    const box = await sandbox();
    const lines = Array.from(
      { length: 20_000 },
      (_, index) => `${LINE_NUMBER} ${index} ${HEDGEHOG}`,
    );
    const { records } = await recordsOf(
      await fileOf(box, 'big.log', `${lines.join('\n')}\n`),
    );
    expect(records.map((record) => record.text)).toEqual(lines);
  });

  test('CRLF endings are dropped and blank lines are not records', async () => {
    const box = await sandbox();
    const { records } = await recordsOf(
      await fileOf(box, 'crlf.log', 'one\r\n\r\ntwo\r\n'),
    );
    expect(records.map((record) => record.text)).toEqual(['one', 'two']);
  });
});

describe('a multiline stack is one record', () => {
  test('indented lines join the record above; the first is kept as its frame', async () => {
    const box = await sandbox();
    const content = [
      'Error: boom',
      '    at first (/srv/a.js:1:1)',
      '    at second (/srv/b.js:2:2)',
      'next record',
      '    at only (/srv/c.js:3:3)',
      '',
    ].join('\n');
    const { records } = await recordsOf(await fileOf(box, 's.log', content));
    expect(records).toEqual([
      { text: 'Error: boom', frame: 'at first (/srv/a.js:1:1)' },
      { text: 'next record', frame: 'at only (/srv/c.js:3:3)' },
    ]);
  });
});

describe('a line over the cap is counted, not read', () => {
  test('the runaway line is dropped whole and its neighbours are intact', async () => {
    const box = await sandbox();
    const runaway = 'x'.repeat(200 * 1024);
    const { records, tally } = await recordsOf(
      await fileOf(box, 'r.log', `before\n${runaway}\nafter\n${runaway}`),
    );
    expect(records.map((record) => record.text)).toEqual(['before', 'after']);
    expect(tally.oversizedLines).toBe(2);
  });
});

describe('a file is opened only when it is safe to read', () => {
  test('a symlink is refused and says so', async () => {
    const box = await sandbox();
    const target = await box.write('real.log', 'x\n', NOW);
    const link = await box.symlinkTo(target, 'link.log');
    const inventory = await inventoryLogFiles([link], 0);
    expect(inventory.files).toEqual([]);
    expect(inventory.failures.map((failure) => failure.code)).toEqual(['file-not-safe']);
  });

  test('a path swapped for a symlink after the inventory is refused at open', async () => {
    const box = await sandbox();
    const target = await box.write('real.log', 'x\n', NOW);
    const link = await box.symlinkTo(target, 'link.log');
    const file: ReadableLogFile = {
      path: link,
      mtimeMs: Date.parse(NOW),
      compression: 'none',
    };
    expect((await failureOf(() => recordsOf(file))).code).toBe('file-not-safe');
  });

  test('a hard-linked file is refused', async () => {
    const box = await sandbox();
    const original = await box.write('real.log', 'x\n', NOW);
    const second = await box.hardLinkTo(original, 'second.log');
    const file: ReadableLogFile = {
      path: second,
      mtimeMs: Date.parse(NOW),
      compression: 'none',
    };
    expect((await failureOf(() => recordsOf(file))).code).toBe('file-not-safe');
  });

  test('a missing file and an unsupported compression are told apart', async () => {
    const box = await sandbox();
    const inventory = await inventoryLogFiles(
      [`${box.root}/gone.log`, `${box.root}/old.log.zst`],
      0,
    );
    expect(inventory.failures.map((failure) => failure.code)).toEqual([
      'file-unreadable',
      'file-unsupported',
    ]);
  });

  test('a gzip file that is not gzip fails with its cause kept', async () => {
    const box = await sandbox();
    const renamed = await box.write('fake.log.gz', 'not gzip at all\n', NOW, false);
    const [file] = (await inventoryLogFiles([renamed], 0)).files;
    if (!file) throw new Error('inventory');
    const failure = await failureOf(() => recordsOf(file));
    expect(failure.code).toBe('file-unreadable');
    expect(failure.cause).toBeInstanceOf(Error);
  });
});

describe('the inventory orders and prunes', () => {
  test('rotations come oldest first and files older than the epoch are set aside', async () => {
    const box = await sandbox();
    const newest = await box.write('app.log', 'c\n', '2026-10-04T00:00:00.000Z');
    const middle = await box.write('app.log.1', 'b\n', '2026-10-03T00:00:00.000Z');
    const oldest = await box.write('app.log.2', 'a\n', '2026-10-02T00:00:00.000Z');
    const ancient = await box.write('app.log.3', 'z\n', '2026-09-01T00:00:00.000Z');
    const inventory = await inventoryLogFiles(
      [newest, ancient, middle, oldest],
      Date.parse('2026-10-01T00:00:00.000Z'),
    );
    expect(inventory.files.map((file) => file.path)).toEqual([oldest, middle, newest]);
    expect(inventory.skippedBeforeEpoch).toBe(1);
  });
});

describe('a budget ends a read and says why', () => {
  const lines = `${'a line of some length\n'.repeat(20_000)}`;

  test('bytes', async () => {
    const box = await sandbox();
    const file = await fileOf(box, 'b.log', lines);
    const { records, tally } = await recordsOf(
      file,
      new ReadBudget(100_000, 60_000, 65_536, undefined),
    );
    expect(tally.stoppedBy).toBe('byte-budget');
    expect(records.length).toBeGreaterThan(0);
    expect(records.length).toBeLessThan(20_000);
  });

  test('an abort signal', async () => {
    const box = await sandbox();
    const file = await fileOf(box, 'b.log', lines);
    const { tally } = await recordsOf(file, roomy(AbortSignal.abort()));
    expect(tally.stoppedBy).toBe('aborted');
  });

  test('time', async () => {
    const box = await sandbox();
    const file = await fileOf(box, 'b.log', lines);
    const { tally } = await recordsOf(
      file,
      new ReadBudget(2 ** 40, -1, 65_536, undefined),
    );
    expect(tally.stoppedBy).toBe('time-budget');
  });

  test('an unbounded budget reads to the end', async () => {
    const box = await sandbox();
    const file = await fileOf(box, 'b.log', lines);
    const { records, tally } = await recordsOf(file);
    expect(tally.stoppedBy).toBeUndefined();
    expect(records).toHaveLength(20_000);
  });
});
