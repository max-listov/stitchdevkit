import { describe, expect, test } from 'bun:test';
import { unitEndRecordOf } from '../src/foreign-text/journalctl.ts';
import {
  describeRunMemoryExceeded,
  readEndedScopeMemory,
} from '../src/node/run-scope-memory.ts';

const UNIT = 'devkit-run-0123456789ab.scope';

describe('the journal of an ended scope', () => {
  test('names the result and the memory peak of that unit only', () => {
    const text = [
      `Started ${UNIT} - [systemd-run] /usr/bin/bun test.`,
      `${UNIT}: The kernel OOM killer killed some processes in this unit.`,
      'devkit-run-ffffffffffff.scope: Consumed 3s CPU time over 4s wall clock time, 9G memory peak.',
      `${UNIT}: Failed with result 'oom-kill'.`,
      `${UNIT}: Consumed 1h 16min 24.341s CPU time over 16min 40.481s wall clock time, 8.7G memory peak.`,
    ].join('\n');
    expect(unitEndRecordOf(text, UNIT)).toEqual({
      ended: true,
      result: 'oom-kill',
      consumed: true,
      memoryPeakBytes: Math.round(8.7 * 1024 ** 3),
    });
    expect(unitEndRecordOf(`${UNIT}: Deactivated successfully.\n`, UNIT)).toEqual({
      ended: true,
      result: null,
      consumed: false,
      memoryPeakBytes: null,
    });
    expect(
      unitEndRecordOf(
        `${UNIT}: Consumed 59ms CPU time over 68ms wall clock time, 96M memory peak.`,
        UNIT,
      ).memoryPeakBytes,
    ).toBe(96 * 1024 ** 2);
    expect(unitEndRecordOf(`Started ${UNIT}.`, UNIT).ended).toBe(false);
  });

  test('is read until the unit has ended, and the peak line is given a bounded moment', async () => {
    let now = 0;
    const clock = {
      now: () => now,
      sleep: async (milliseconds: number) => {
        now += milliseconds;
      },
    };
    const pages = [
      `Started ${UNIT}.`,
      `Started ${UNIT}.\n${UNIT}: Failed with result 'oom-kill'.`,
      `Started ${UNIT}.\n${UNIT}: Failed with result 'oom-kill'.\n${UNIT}: Consumed 2s CPU time, 1.5G memory peak.`,
    ];
    let reads = 0;
    const memory = await readEndedScopeMemory(
      { unit: UNIT, manager: 'system' },
      {
        readJournal: async () => pages[Math.min(reads++, pages.length - 1)] ?? '',
        clock,
      },
    );
    expect(memory).toEqual({
      oomKilled: true,
      ended: true,
      memoryPeakBytes: Math.round(1.5 * 1024 ** 3),
    });
    expect(reads).toBe(3);

    now = 0;
    const withoutPeak = await readEndedScopeMemory(
      { unit: UNIT, manager: 'system' },
      {
        readJournal: async () => `${UNIT}: Failed with result 'oom-kill'.`,
        clock,
      },
    );
    expect(withoutPeak).toEqual({ oomKilled: true, ended: true, memoryPeakBytes: null });
    expect(now).toBeLessThanOrEqual(1_000);

    const unknown = await readEndedScopeMemory(
      { unit: UNIT, manager: 'system' },
      { readJournal: async () => 'other units only', clock },
    );
    expect(unknown).toBeNull();
    expect(
      await readEndedScopeMemory(
        { unit: UNIT, manager: 'system' },
        { readJournal: async () => null, clock },
      ),
    ).toBeNull();
  });

  test('the refusal names oom-kill, the scope, the peak and the envelope', () => {
    expect(
      describeRunMemoryExceeded(
        UNIT,
        { oomKilled: true, ended: true, memoryPeakBytes: 9 * 1024 ** 3 },
        9216,
      ),
    ).toBe(
      `run-memory-exceeded: ${UNIT} was stopped by systemd after the kernel killed a process of it for memory (oom-kill); peak 9216 MiB, envelope 9216 MiB`,
    );
    expect(
      describeRunMemoryExceeded(
        UNIT,
        { oomKilled: true, ended: true, memoryPeakBytes: null },
        64,
      ),
    ).toContain('peak at the envelope (systemd wrote no peak line), envelope 64 MiB');
  });
});
