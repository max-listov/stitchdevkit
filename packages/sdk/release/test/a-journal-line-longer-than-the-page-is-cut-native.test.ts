import { expect } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess, runProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { untilRead } from '../../../../test/fixtures/until.ts';
import { runFiniteCommand } from '../../src/command.ts';
import { readSystemdJournalLog } from '../src/runtime/logs/journal-logs.ts';
import type { RuntimeTargetLogSlice } from '../src/runtime/owner/owner-outcomes.ts';

/*
 * The shared journal reader on a real journald: an entry longer than the page is cut with the
 * count of bytes it shows and the cursor moves past it, and a page of long entries that would
 * outgrow the bytes one journalctl run may write is read in smaller pages, not refused.
 *
 * The entries are written through journald's native protocol from one process, because two
 * shortcuts each lose entries. A line on a unit's standard output is split at 48 KiB
 * (`LineMax=`) before it reaches the journal. And journald names the unit of an entry from its
 * sender's cgroup, so an entry whose sender exits before journald reads it (one `logger` per
 * entry) is kept without the unit, and `--unit` does not find it: measured, five of six.
 */

const nativeTest = testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    needs.systemd(),
    needs.command('systemd-run'),
    needs.command('python3'),
  ),
);

const roots = temporaryRoots();

/*
 * Each word is one entry, a number being that many bytes of `a`, sent in a sealed memfd so its
 * size is not bounded by a datagram. After the first word the writer waits for the gate file,
 * so the test holds a cursor before the rest; after the last it waits for the end file, so it
 * is alive while journald reads what it sent.
 */
const WRITER = `
import fcntl, os, socket, struct, sys, time
gate, words = sys.argv[1], sys.argv[2:]
journal = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
journal.connect('/run/systemd/journal/socket')
seals = fcntl.F_SEAL_SEAL | fcntl.F_SEAL_SHRINK | fcntl.F_SEAL_GROW | fcntl.F_SEAL_WRITE
def wait_for(path):
    deadline = time.monotonic() + 300
    while not os.path.exists(path) and time.monotonic() < deadline:
        time.sleep(0.05)
for index, word in enumerate(words):
    message = (b'a' * int(word)) if word.isdigit() else word.encode()
    fd = os.memfd_create('entry', os.MFD_ALLOW_SEALING)
    os.write(fd, b'MESSAGE\\n' + struct.pack('<Q', len(message)) + message + b'\\n')
    fcntl.fcntl(fd, fcntl.F_ADD_SEALS, seals)
    socket.send_fds(journal, [b''], [fd])
    os.close(fd)
    if index == 0:
        wait_for(gate)
wait_for(gate + '.end')
`;

type Writer = { unit: string; release(): Promise<void>; end(): Promise<void> };

/** A unit that writes `first`, waits to be released, then writes `rest`. */
async function startWriter(
  name: string,
  first: string,
  rest: readonly string[],
): Promise<Writer> {
  const root = await roots('devkit-journal-');
  const gate = path.join(root, 'gate');
  const unit = `devkit-probe-${name}-${process.pid}.service`;
  await requireProcess(
    [
      'systemd-run',
      '--quiet',
      '--collect',
      '--unit',
      unit,
      'python3',
      '-I',
      '-c',
      WRITER,
      gate,
      first,
      ...rest,
    ],
    '/',
    { timeoutMs: 60_000 },
  );
  return {
    unit,
    release: () => writeFile(gate, ''),
    async end() {
      await writeFile(`${gate}.end`, '');
      await runProcess(['systemctl', 'stop', unit], '/', { timeoutMs: 60_000 });
    },
  };
}

function readPage(unit: string, maxBytes: number, maxLines: number, after?: string) {
  return readSystemdJournalLog({
    query: {
      command: runFiniteCommand,
      domainArgs: [],
      unit,
      signal: AbortSignal.timeout(60_000),
    },
    ...(after === undefined ? {} : { after }),
    maxBytes,
    maxLines,
  });
}

/** The pages after `after`, until one is empty or is not a page of lines. */
async function readAll(unit: string, maxBytes: number, maxLines: number, after: string) {
  const pages: RuntimeTargetLogSlice[] = [];
  let cursor = after;
  for (let page = 0; page < 40; page += 1) {
    const slice = await readPage(unit, maxBytes, maxLines, cursor);
    pages.push(slice);
    if (slice.status !== 'live' && slice.status !== 'ended') break;
    if (slice.lines.length === 0) break;
    cursor = slice.cursor;
  }
  return pages;
}

/** The lines the unit wrote, without systemd's own words about the unit. */
const linesOf = (pages: readonly RuntimeTargetLogSlice[]) =>
  pages
    .flatMap((page) => ('lines' in page ? page.lines : []))
    .filter((line) => /^(first-line|small-line|a+|\[devkit)/u.test(line));

/*
 * The first page without a cursor is the tail of the journal, so the cursor the test reads from
 * is taken while the unit has written only its first line.
 */
async function cursorAfterFirstLine(writer: Writer, maxBytes: number): Promise<string> {
  const first = await untilRead(
    () => readPage(writer.unit, maxBytes, 100),
    (slice) => 'lines' in slice && slice.lines.includes('first-line'),
    30_000,
    'the journal holding the first line',
  );
  if (!('cursor' in first)) throw new Error('the first page has no cursor');
  await writer.release();
  return first.cursor;
}

nativeTest(
  'an entry longer than the page is cut with the bytes it shows, and the reader goes on past it',
  async () => {
    const writer = await startWriter('jlong', 'first-line', ['65536', 'small-line']);
    try {
      const after = await cursorAfterFirstLine(writer, 32_768);
      const pages = await untilRead(
        () => readAll(writer.unit, 32_768, 100, after),
        (read) => linesOf(read).includes('small-line'),
        60_000,
        'the reader reaching the line after the long one',
      );
      const lines = linesOf(pages);
      const long = lines[0] ?? '';
      expect(long).toMatch(/^a+ \[devkit: \d+ of 65536 bytes shown\]$/);
      expect(Buffer.byteLength(long) + 1).toBeLessThanOrEqual(32_768);
      expect(lines[1]).toBe('small-line');
    } finally {
      await writer.end();
    }
  },
  180_000,
);

nativeTest(
  'a page of long entries that outgrows one journalctl run is read in smaller pages, and an entry larger than any page is said and passed',
  async () => {
    const rest = [...Array.from({ length: 30 }, () => '40000'), '1200000', 'small-line'];
    const writer = await startWriter('jpage', 'first-line', rest);
    try {
      const after = await cursorAfterFirstLine(writer, 1_048_576);
      const pages = await untilRead(
        () => readAll(writer.unit, 1_048_576, 100, after),
        (read) => linesOf(read).includes('small-line'),
        120_000,
        'the reader reaching the line after the largest one',
      );
      expect(
        pages.every((page) => page.status === 'live' || page.status === 'ended'),
      ).toBe(true);
      const lines = linesOf(pages);
      expect(lines.filter((line) => line.length === 40_000)).toHaveLength(30);
      expect(lines.at(-2)).toContain('is not shown]');
      expect(lines.at(-1)).toBe('small-line');
    } finally {
      await writer.end();
    }
  },
  300_000,
);

nativeTest(
  'a newest entry larger than any page leaves the journal readable, with and without a cursor',
  async () => {
    const writer = await startWriter('jtail', 'first-line', ['1200000']);
    try {
      const after = await cursorAfterFirstLine(writer, 1_048_576);
      const pages = await untilRead(
        () => readAll(writer.unit, 1_048_576, 100, after),
        (read) => linesOf(read).some((line) => line.includes('is not shown]')),
        120_000,
        'the reader reaching the largest entry, the newest of the unit',
      );
      expect(
        pages.every((page) => page.status === 'live' || page.status === 'ended'),
      ).toBe(true);
      /* The tail is the same oversized entry: a read from the start answers as well. */
      const fresh = await readPage(writer.unit, 32_768, 100);
      expect(fresh.status).toBe('live');
    } finally {
      await writer.end();
    }
  },
  180_000,
);

nativeTest(
  'a cursor the journal cannot seek to answers with its oldest entry, so the reader reads what the journal still holds',
  async () => {
    const writer = await startWriter('joldest', 'first-line', [
      'second-line',
      'third-line',
    ]);
    try {
      await cursorAfterFirstLine(writer, 32_768);
      await untilRead(
        () => readPage(writer.unit, 32_768, 100),
        (slice) => 'lines' in slice && slice.lines.includes('third-line'),
        30_000,
        'the journal holding the last line',
      );
      const unseekable = `jl1_${Buffer.from(JSON.stringify({ journal: 'not-a-journal-cursor' })).toString('base64url')}`;
      const truncated = await readPage(writer.unit, 32_768, 100, unseekable);
      if (truncated.status !== 'truncated')
        throw new Error(`expected truncated, got ${truncated.status}`);
      const lines = (
        await readAll(writer.unit, 32_768, 100, truncated.firstAvailableCursor)
      )
        .flatMap((page) => ('lines' in page ? page.lines : []))
        .filter((line) => line.endsWith('-line'));
      /* The oldest entry of the unit is the one the cursor names; everything after it follows. */
      expect(lines.slice(-2)).toEqual(['second-line', 'third-line']);
    } finally {
      await writer.end();
    }
  },
  180_000,
);
