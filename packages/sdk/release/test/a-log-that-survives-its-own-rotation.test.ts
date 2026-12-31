import { describe, expect, test } from 'bun:test';
import { appendFile, rename, truncate, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { readTargetFileLog } from '../src/runtime/logs/target-logs.ts';

const tempRoot = temporaryRoots();

async function root() {
  const created = await tempRoot('devkit-target-log-');
  return created;
}

const page = (file: string, after?: string) =>
  readTargetFileLog({
    file,
    stream: 'out',
    ...(after === undefined ? {} : { after }),
    maxBytes: 64 * 1024,
    maxLines: 100,
  });

describe('a target log that survives its own rotation', () => {
  /*
   * The negative control this whole mechanism is built around. A reader that
   * receives an empty page after a rotation concludes that the service went
   * quiet — a statement about the service, drawn from a fact about the log.
   */
  test('a source replaced between two reads answers truncated with a usable cursor', async () => {
    const directory = await root();
    const file = path.join(directory, 'out.log');
    await writeFile(file, 'first line\nsecond line\n');
    const opened = await page(file);
    if (opened.status !== 'live') throw new Error('expected a live page');
    expect(opened.lines).toEqual(['first line', 'second line']);

    /* Exactly what a rotation does: the name stays, the file behind it changes. */
    await rename(file, path.join(directory, 'out.log.1'));
    await writeFile(file, 'after the rotation\n');

    const next = await page(file, opened.cursor);
    expect(next.status).toBe('truncated');
    if (next.status !== 'truncated') throw new Error('expected a truncated page');
    expect(next.stream).toBe('out');
    expect(next.reason).toContain('replaced');

    /* And the cursor it offers is usable straight away, on the new source. */
    const resumed = await page(file, next.firstAvailableCursor);
    if (resumed.status !== 'live') throw new Error('expected the new source');
    expect(resumed.lines).toEqual(['after the rotation']);
  });

  test('a source truncated in place is named too, not read from the middle', async () => {
    const directory = await root();
    const file = path.join(directory, 'out.log');
    await writeFile(file, 'a longer first generation of output\n');
    const opened = await page(file);
    if (opened.status !== 'live') throw new Error('expected a live page');

    await truncate(file, 0);
    await writeFile(file, 'short\n');
    const next = await page(file, opened.cursor);
    expect(next.status).toBe('truncated');
    if (next.status !== 'truncated') throw new Error('expected a truncated page');
    expect(next.reason).toContain('shorter');
  });

  test('a quiet source returns no lines and the same position', async () => {
    const directory = await root();
    const file = path.join(directory, 'out.log');
    await writeFile(file, 'one line\n');
    const opened = await page(file);
    if (opened.status !== 'live') throw new Error('expected a live page');
    const quiet = await page(file, opened.cursor);
    if (quiet.status !== 'live') throw new Error('expected a live page');
    expect(quiet.lines).toEqual([]);
    expect(quiet.cursor).toBe(opened.cursor);
  });

  test('a half-written line waits for its newline instead of arriving broken', async () => {
    const directory = await root();
    const file = path.join(directory, 'out.log');
    await writeFile(file, 'complete line\nhalf of a li');
    const opened = await page(file);
    if (opened.status !== 'live') throw new Error('expected a live page');
    expect(opened.lines).toEqual(['complete line']);

    await writeFile(file, 'complete line\nhalf of a line is now whole\n');
    const next = await page(file, opened.cursor);
    if (next.status !== 'live') throw new Error('expected a live page');
    expect(next.lines).toEqual(['half of a line is now whole']);
  });

  test('a secret in the output does not reach the page', async () => {
    const directory = await root();
    const file = path.join(directory, 'out.log');
    await writeFile(file, 'sending with token abcd-secret-1234 now\n');
    const slice = await readTargetFileLog({
      file,
      stream: 'err',
      maxBytes: 4096,
      maxLines: 10,
      secrets: ['abcd-secret-1234'],
    });
    if (slice.status !== 'live') throw new Error('expected a live page');
    expect(slice.lines[0]).not.toContain('abcd-secret-1234');
    expect(slice.stream).toBe('err');
    /* And the page says how much it had to work with: one name, one value. */
    expect(slice.redaction).toEqual({ declaredNames: 1, appliedValues: 1 });
  });

  /*
   * Zero is the answer that matters and the one a reader cannot otherwise get. A
   * live bot's own token sat twenty-six times in its output while its action
   * declared no names at all: the mechanism was working and had nothing to cut.
   * Without the number, "redaction exists" reads as "this page is safe".
   */
  test('a page with nothing declared says zero rather than implying safety', async () => {
    const directory = await root();
    const file = path.join(directory, 'out.log');
    await writeFile(file, 'sending with token abcd-secret-1234 now\n');
    const slice = await readTargetFileLog({
      file,
      stream: 'out',
      maxBytes: 4096,
      maxLines: 10,
      declaredSecretNames: 0,
    });
    if (slice.status !== 'live') throw new Error('expected a live page');
    expect(slice.redaction).toEqual({ declaredNames: 0, appliedValues: 0 });
    /* The secret is in the page, because nobody declared it. That is the point. */
    expect(slice.lines[0]).toContain('abcd-secret-1234');
  });

  /* A declared name the node cannot resolve removes nothing, and says so. */
  test('a declared name without a value is counted as declared and not as applied', async () => {
    const directory = await root();
    const file = path.join(directory, 'out.log');
    await writeFile(file, 'ordinary line\n');
    const slice = await readTargetFileLog({
      file,
      stream: 'out',
      maxBytes: 4096,
      maxLines: 10,
      secrets: [],
      declaredSecretNames: 3,
    });
    if (slice.status !== 'live') throw new Error('expected a live page');
    expect(slice.redaction).toEqual({ declaredNames: 3, appliedValues: 0 });
  });

  test('a missing source is named, and a foreign cursor does not read anything', async () => {
    const directory = await root();
    const file = path.join(directory, 'out.log');
    expect((await page(file)).status).toBe('not-found');
    await writeFile(file, 'line\n');
    const foreign = await page(file, 'not-a-cursor-from-here');
    expect(foreign.status).toBe('truncated');
  });

  /*
   * Two channels rotate apart, and the partner session asked for both halves of
   * that: a rotation on one channel must not be reported on the other, and a
   * rotation on the channel nobody is watching has to be waiting there when the
   * person switches to it — not silence.
   */
  test('each channel answers for itself when both are replaced, and when only one is', async () => {
    const directory = await root();
    const out = path.join(directory, 'out.log');
    const err = path.join(directory, 'err.log');
    await writeFile(out, 'out first\n');
    await writeFile(err, 'err first\n');
    const channel = (file: string, stream: 'out' | 'err', after?: string) =>
      readTargetFileLog({
        file,
        stream,
        ...(after === undefined ? {} : { after }),
        maxBytes: 64 * 1024,
        maxLines: 100,
      });
    const openedOut = await channel(out, 'out');
    const openedErr = await channel(err, 'err');
    if (openedOut.status !== 'live' || openedErr.status !== 'live') {
      throw new Error('expected two live pages');
    }

    /* Only the channel nobody is watching rotates. */
    await rename(err, path.join(directory, 'err.log.1'));
    await writeFile(err, 'err after the rotation\n');
    const quietOut = await channel(out, 'out', openedOut.cursor);
    if (quietOut.status !== 'live') throw new Error('the watched channel did not rotate');
    expect(quietOut.lines).toEqual([]);
    /* And switching to it says what happened rather than showing nothing. */
    const switched = await channel(err, 'err', openedErr.cursor);
    expect(switched.status).toBe('truncated');
    if (switched.status !== 'truncated') throw new Error('expected a truncated page');
    expect(switched.stream).toBe('err');

    /* Then both at once: each side answers truncated about its own source. */
    await rename(out, path.join(directory, 'out.log.1'));
    await writeFile(out, 'out after the rotation\n');
    const bothOut = await channel(out, 'out', openedOut.cursor);
    const bothErr = await channel(err, 'err', switched.firstAvailableCursor);
    expect(bothOut.status).toBe('truncated');
    if (bothOut.status !== 'truncated') throw new Error('expected a truncated page');
    if (bothErr.status !== 'live') throw new Error('the reissued cursor must read');
    expect(bothErr.lines).toEqual(['err after the rotation']);
    const resumed = await channel(out, 'out', bothOut.firstAvailableCursor);
    if (resumed.status !== 'live') throw new Error('expected the new source');
    expect(resumed.lines).toEqual(['out after the rotation']);
  });
});

/*
 * The defect a consumer found by looking at the CLOCK on the lines, not at whether
 * lines arrived. Measured on a live service: the file held 1030622 bytes, its first
 * line was from 09:11 and its last from 23:55, and a 262144-byte page meant a
 * person pressing "output" read lines fifteen hours old with three more presses to
 * reach now. Everything about the mechanism worked; it answered a different
 * question than the one the panel asks. The default stays at the beginning — that is
 * what reading a log means — and the end became something a caller can ask for.
 */
describe('a page that starts where the service is now', () => {
  const page = (
    file: string,
    options: { after?: string; from?: 'start' | 'end'; maxBytes?: number } = {},
  ) =>
    readTargetFileLog({
      file,
      stream: 'out',
      ...(options.after === undefined ? {} : { after: options.after }),
      ...(options.from === undefined ? {} : { from: options.from }),
      maxBytes: options.maxBytes ?? 64 * 1024,
      maxLines: 100,
    });

  /** A file whose lines say which one they are, so a page can be placed in it. */
  async function history(file: string, count: number) {
    await writeFile(
      file,
      `${Array.from({ length: count }, (_, index) => `line ${index + 1}`).join('\n')}\n`,
    );
  }

  test('the last page holds the newest lines, and the first page still holds the oldest', async () => {
    const directory = await root();
    const file = path.join(directory, 'out.log');
    await history(file, 200);

    /* A ceiling small enough that the first page cannot reach the end. */
    const first = await page(file, { maxBytes: 200 });
    if (first.status !== 'live') throw new Error('expected a live page');
    expect(first.lines[0]).toBe('line 1');
    expect(first.lines.at(-1)).not.toBe('line 200');

    const last = await page(file, { from: 'end', maxBytes: 200 });
    if (last.status !== 'live') throw new Error('expected a live page');
    expect(last.lines.at(-1)).toBe('line 200');
    /* And it did not begin in the middle of a line, which would read as corruption. */
    expect(last.lines[0]).toMatch(/^line \d+$/);
  });

  test('a cursor from the last page continues the stream instead of replaying history', async () => {
    const directory = await root();
    const file = path.join(directory, 'out.log');
    await history(file, 200);
    const last = await page(file, { from: 'end', maxBytes: 200 });
    if (last.status !== 'live') throw new Error('expected a live page');

    await appendFile(file, 'line 201\n');
    const next = await page(file, { after: last.cursor });
    if (next.status !== 'live') throw new Error('expected a live page');
    expect(next.lines).toEqual(['line 201']);
  });

  test('the tail cursor is a position, so a quiet service answers nothing from it', async () => {
    const directory = await root();
    const file = path.join(directory, 'out.log');
    await history(file, 50);
    const opened = await page(file, { maxBytes: 200 });
    if (opened.status !== 'live') throw new Error('expected a live page');

    /* Jumping to the end: nothing has happened since, so nothing is the answer. */
    const quiet = await page(file, { after: opened.tailCursor });
    if (quiet.status !== 'live') throw new Error('expected a live page');
    expect(quiet.lines).toEqual([]);

    await appendFile(file, 'line 51\n');
    const fresh = await page(file, { after: opened.tailCursor });
    if (fresh.status !== 'live') throw new Error('expected a live page');
    expect(fresh.lines).toEqual(['line 51']);
  });

  test('a file smaller than the ceiling answers the same page from either end', async () => {
    const directory = await root();
    const file = path.join(directory, 'out.log');
    await history(file, 3);
    const fromStart = await page(file);
    const fromEnd = await page(file, { from: 'end' });
    if (fromStart.status !== 'live' || fromEnd.status !== 'live') {
      throw new Error('expected two live pages');
    }
    expect(fromEnd.lines).toEqual(['line 1', 'line 2', 'line 3']);
    expect(fromEnd.cursor).toBe(fromStart.cursor);
  });
});

/*
 * The place where the next page begins was counted from the lines the page shows. An empty line is
 * not shown and a letter may have two bytes, so the place fell behind the file and the end of a line
 * came again as a line of its own.
 */
describe('a page that ends where the file says', () => {
  /** Every line of a file, read page after page until nothing is left. */
  async function all(
    file: string,
    options: { maxBytes: number; from?: 'end'; secrets?: string[] },
  ): Promise<string[]> {
    const lines: string[] = [];
    let after: string | undefined;
    for (;;) {
      const slice = await readTargetFileLog({
        file,
        stream: 'out',
        after,
        maxLines: 100,
        ...options,
      });
      if (slice.status !== 'live')
        throw new Error(`expected a live page: ${slice.status}`);
      lines.push(...slice.lines);
      if (slice.cursor === after || slice.cursor === slice.tailCursor) return lines;
      after = slice.cursor;
    }
  }

  test('empty lines do not bring the end of a line a second time', async () => {
    const file = path.join(await root(), 'out.log');
    await writeFile(file, 'one\n\n\n\nhello\n');
    const opened = await page(file);
    if (opened.status !== 'live') throw new Error('expected a live page');
    expect(opened.lines).toEqual(['one', 'hello']);
    expect(opened.cursor).toBe(opened.tailCursor);
    await appendFile(file, '\nnext\n');
    const next = await page(file, opened.cursor);
    if (next.status !== 'live') throw new Error('expected a live page');
    expect(next.lines).toEqual(['next']);
  });

  test('a last page that begins inside a line of two-byte letters ends at the end of the file', async () => {
    const file = path.join(await root(), 'out.log');
    await writeFile(
      file,
      `${'\u043f\u0440\u0438\u0432\u0435\u0442 \u043c\u0438\u0440\n'.repeat(20)}\u043a\u043e\u043d\u0435\u0446\n`,
    );
    const lines = await all(file, { maxBytes: 100, from: 'end' });
    expect(
      lines.filter((line) => line === '\u043a\u043e\u043d\u0435\u0446'),
    ).toHaveLength(1);
    expect(new Set(lines).size).toBe(2);
  });

  test('a line longer than the page comes in parts, and the reader goes past it', async () => {
    const file = path.join(await root(), 'out.log');
    const long = '\u0436'.repeat(500);
    await writeFile(file, `before\n${long}\nafter\n`);
    const lines = await all(file, { maxBytes: 201 });
    expect(lines[0]).toBe('before');
    expect(lines.at(-1)).toBe('after');
    expect(lines.slice(1, -1).join('')).toBe(long);
  });

  test('a secret between two parts of a long line is still cut out', async () => {
    const secret = 'abcd-secret-1234';
    /* Every place the end of a page can fall on. */
    for (let before = 80; before <= 100; before += 1) {
      const file = path.join(await root(), 'out.log');
      await writeFile(file, `${'x'.repeat(before)}${secret}${'y'.repeat(150)}\n`);
      const text = (await all(file, { maxBytes: 100, secrets: [secret] })).join('');
      expect(text).toBe(`${'x'.repeat(before)}[REDACTED]${'y'.repeat(150)}`);
    }
  });
});
