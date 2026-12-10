import { describe, expect, test } from 'bun:test';
import { entry, read } from './fixtures/systemd-journal-reader.ts';

/*
 * A stand's log is read from the journal only when the unit writes to it. A unit whose standard
 * output goes elsewhere — to nothing, a terminal, a socket — has no journal to read, and an empty
 * journal read would say it printed nothing. `kmsg` writes to the kernel log "in addition to the
 * journal" (systemd.exec(5)); a transient unit with `StandardOutput=kmsg` on systemd 259 shows its
 * line under `journalctl -u`.
 */

describe('a stand log read from the journal', () => {
  test('a unit whose output does not reach the journal is refused, not read as an empty journal', async () => {
    /* The values a real systemd 259 reports: `null` (systemd-journald), `tty` (a getty), and the rest. */
    for (const standardOutput of ['null', 'tty', 'socket', 'fd:log', 'inherit']) {
      const seen: string[][] = [];
      const slice = await read({
        seen,
        unitConfig: { stdout: `LogNamespace=\nStandardOutput=${standardOutput}\n` },
        pages: [{ stdout: '' }],
      });
      expect(seen).toEqual([]);
      if (slice.status !== 'unsupported')
        throw new Error(`expected ${standardOutput} refused`);
      expect(slice.reason).toContain(
        `StandardOutput=${standardOutput} does not write to the journal`,
      );
    }
    const unreported = await read({ unitConfig: { stdout: 'LogNamespace=\n' } });
    if (unreported.status !== 'unsupported')
      throw new Error('expected an unreported output refused');
    expect(unreported.reason).toContain('did not report the unit StandardOutput');
    /* The journal modes are still read from the journal. */
    for (const standardOutput of ['journal', 'journal+console', 'kmsg', 'kmsg+console']) {
      const slice = await read({
        unitConfig: { stdout: `LogNamespace=\nStandardOutput=${standardOutput}\n` },
        pages: [{ stdout: `${entry('s=1;i=1', 'a journal line')}\n` }],
      });
      if (slice.status !== 'live') throw new Error(`expected ${standardOutput} read`);
      expect(slice.lines).toEqual(['a journal line']);
    }
  });
});
