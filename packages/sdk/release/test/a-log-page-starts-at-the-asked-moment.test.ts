import { describe, expect, test } from 'bun:test';
import { open, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import type { StageCapture } from '../src/engine/command.ts';
import { logFileOffsetAtInstant } from '../src/host-apps/log-file-instant.ts';
import { createDefaultTargetJournalQuery } from '../src/node/logs/target-log-journal.ts';
import { readFileTargetLogPage } from '../src/node/logs/target-log-resolve.ts';

/*
 * A page asked for from a moment begins with the first line of that moment, not with the last lines
 * after it: a reader opens a log on the first event of an error and goes on from there. The live
 * journal is asked in `a-log-match-searches-the-whole-window-native.test.ts`.
 */

const tempRoot = temporaryRoots();
const binding = { unit: 'com.stitchdevkit.dev.shop-api', namespace: null };
const START = Date.parse('2026-12-11T10:00:00.000Z');
const at = (index: number) => new Date(START + index * 1_000).toISOString();

/** A log of `count` timed lines, a second apart, each followed by a line without a time. */
async function logOf(count: number, padding: number): Promise<string> {
  const file = path.join(await tempRoot('log-from-moment-'), 'shop.log');
  const pad = 'x'.repeat(padding);
  await writeFile(
    file,
    Array.from(
      { length: count },
      (_, index) => `${at(index)} event ${index} ${pad}\n  at step of ${index}\n`,
    ).join(''),
  );
  return file;
}

const names = (page: { lines: readonly { message: string }[] }) =>
  page.lines.map((line) =>
    line.message
      .trim()
      .replace(/^\S+Z /u, '')
      .replace(/ x*$/u, ''),
  );

describe('a log page that starts at the asked moment', () => {
  test('the journal is asked for the first entries of a window, and for the last ones of a tail', async () => {
    const asked: string[][] = [];
    const capture: StageCapture = async (command) => {
      asked.push([...command.args]);
      return { exitCode: 0, signal: null, stdout: '', stderr: '' };
    };
    const query = createDefaultTargetJournalQuery(capture);
    const unit = { unit: 'shop-api.service', namespace: null, lines: 3 };
    await query({ ...unit, reverse: false, since: at(0) });
    await query({ ...unit, reverse: false });
    await query({ ...unit, reverse: false, since: at(0), match: 'failed' });
    await query({ ...unit, reverse: true, since: at(0) });
    await query({ ...unit, reverse: true, match: 'failed' });
    await query({ ...unit, reverse: false, cursor: 's=1' });
    expect(
      asked.map((args) => [
        args[args.indexOf('--lines') + 1],
        args.includes('--reverse') ? 'newest first' : 'oldest first',
      ]),
    ).toEqual([
      ['+3', 'oldest first'],
      ['+3', 'oldest first'],
      ['+3', 'oldest first'],
      ['3', 'newest first'],
      ['3', 'newest first'],
      ['3', 'oldest first'],
    ]);
  });

  test('a file larger than one read is entered at the moment, and the next page goes on', async () => {
    /* About 12 MiB: one filtered read is 4 MiB, so neither its beginning nor its end holds the moment. */
    const logPath = await logOf(6_000, 2_000);
    const read = (input: { from?: 'head'; sinceMs?: number; cursor?: string }) =>
      readFileTargetLogPage({
        binding,
        logPath,
        direction: 'newer',
        limit: 3,
        maxBytes: 65_536,
        ...input,
      });
    for (const index of [0, 1, 2_999, 3_000, 5_998]) {
      const page = await read({ from: 'head', sinceMs: Date.parse(at(index)) });
      expect(names(page)).toEqual([
        `event ${index}`,
        `at step of ${index}`,
        `event ${index + 1}`,
      ]);
      const next = await read({ cursor: page.newerCursor ?? '' });
      expect(names(next)[0]).toBe(`at step of ${index + 1}`);
    }
    /* Between two lines, before the first and after the last. */
    expect(
      names(await read({ from: 'head', sinceMs: Date.parse(at(3_000)) - 1 }))[0],
    ).toBe('event 3000');
    expect(names(await read({ from: 'head', sinceMs: START - 86_400_000 }))[0]).toBe(
      'event 0',
    );
    expect((await read({ from: 'head', sinceMs: Date.parse(at(6_000)) })).lines).toEqual(
      [],
    );
  });

  test('a file without times is read from its beginning', async () => {
    const file = path.join(await tempRoot('log-without-times-'), 'plain.log');
    await writeFile(file, 'plain line\n'.repeat(50_000));
    await using handle = await open(file, 'r');
    expect(await logFileOffsetAtInstant(handle, 550_000, START)).toBe(0);
  });
});
