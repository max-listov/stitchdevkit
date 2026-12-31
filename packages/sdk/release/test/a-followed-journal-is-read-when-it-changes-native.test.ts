import { expect } from 'bun:test';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  missingFrom,
  needs,
  testRequiring,
} from '../../../../test/fixtures/native-required.ts';
import { requireProcess } from '../../../../test/fixtures/run-process.ts';
import { temporaryRoots } from '../../../../test/fixtures/temp-root.ts';
import { until } from '../../../../test/fixtures/until.ts';
import { runFiniteCommand } from '../../src/command.ts';
import { followLog } from '../src/log-follow/follower.ts';
import { journalLogSource } from '../src/log-follow/source.ts';
import { readSystemdJournalLog } from '../src/runtime/logs/journal-logs.ts';

/*
 * The journal of a unit on a real journald, followed: the page is read when the unit writes, not
 * when another unit does and not by a clock.
 */

const nativeTest = testRequiring(
  missingFrom(
    needs.linux(),
    needs.root(),
    needs.systemd(),
    needs.command('systemd-run'),
    needs.command('logger'),
  ),
);
const roots = temporaryRoots();

nativeTest(
  'a followed journal is read when its unit writes and at no other time',
  async () => {
    const root = await roots('devkit-followed-journal-');
    const gate = path.join(root, 'gate');
    const unit = `devkit-probe-follow-${process.pid}.service`;
    const script = `echo first; while [ ! -e "${gate}" ]; do sleep 0.05; done; echo second; exec sleep 300`;
    await requireProcess(
      ['systemd-run', '--quiet', '--collect', '--unit', unit, '/bin/sh', '-c', script],
      '/',
      { timeoutMs: 60_000 },
    );
    const left = new AbortController();
    let reads = 0;
    const read = async (after: string | undefined, signal: AbortSignal) => {
      const slice = await readSystemdJournalLog({
        query: { command: runFiniteCommand, domainArgs: [], unit, signal },
        ...(after === undefined ? {} : { after }),
        maxBytes: 65_536,
        maxLines: 100,
      });
      reads += 1;
      if (!('lines' in slice)) throw new Error(`the journal answered ${slice.status}`);
      return slice;
    };
    const lines: string[] = [];
    const following = (async () => {
      for await (const frame of followLog({
        signal: left.signal,
        read: async (after, signal) => {
          const slice = await read(after, signal);
          return {
            frame: slice,
            cursor: slice.cursor,
            lines: slice.lines.length,
            more: false,
            notice: null,
            last: false,
            source: journalLogSource({ unit }),
          };
        },
      }))
        lines.push(...frame.lines);
    })();
    try {
      await until(() => lines.includes('first'), 30_000);
      /* The start of `journalctl` reports the last second once more; after that the unit is quiet. */
      // sleeps: the time journalctl may take to report the entries it was asked to begin with.
      await Bun.sleep(1_500);
      const settled = reads;
      await requireProcess(
        ['logger', '--tag', 'devkit-probe-other', 'another unit speaks'],
        '/',
      );
      // sleeps: a window in which nothing may be read, although the journal itself has grown.
      await Bun.sleep(1_500);
      expect(reads).toBe(settled);
      await writeFile(gate, '');
      await until(() => lines.includes('second'), 30_000);
    } finally {
      left.abort();
      await following;
      await requireProcess(['systemctl', 'stop', unit], '/', { timeoutMs: 60_000 });
    }
  },
);
