import { expect, test } from 'bun:test';
import { until } from '../../../../test/fixtures/until.ts';
import { startRunMeter } from '../../src/run-usage.ts';
import { createGuestMeter } from '../src/system/launchd-guests.ts';
import { type ProcessTable, parsePsTable } from '../src/system/process-table.ts';

/*
 * A check of an application started a virtual machine and one of a phone a simulator. Both live below
 * `launchd`: the machine worked at two processors and at seven, and both runs were measured under one.
 */

const RUN = 100;
const BEGAN = 1_000_000;
const MACHINE =
  '/System/Library/Frameworks/Virtualization.framework/Versions/A/XPCServices/com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine';

/** `pid`, `ppid`, `rss`, `time`, `etime` and the command, as `ps` of a Mac prints them. */
const table = (
  ...rows: [number, number, number, string, string, string][]
): ProcessTable => parsePsTable(rows.map((row) => ` ${row.join('  ')}`).join('\n'));
const OWN = [RUN, 1, 10, '0:01.00', '00:11', '/usr/local/bin/bun'] as const;

const meter = () => createGuestMeter({ root: RUN, startedAt: BEGAN });

test('a virtual machine the run called for counts whole, with everything in it', () => {
  const guests = meter();
  expect(guests.see(table([...OWN]), BEGAN + 10_000)).toEqual({
    cpuMs: 0,
    memoryBytes: 0,
  });
  const first = table(
    [...OWN],
    [101, RUN, 10, '0:00.10', '00:09', '/opt/homebrew/bin/tart'],
    [300, 1, 2_048, '0:12.50', '00:08', MACHINE],
  );
  expect(guests.see(first, BEGAN + 20_000)).toEqual({
    cpuMs: 12_500,
    memoryBytes: 2_048 * 1_024,
  });
  /* The command that called for it has ended, and the machine still works for the run. */
  const later = table([...OWN], [300, 1, 4_096, '1:02.50', '01:08', MACHINE]);
  expect(guests.see(later, BEGAN + 80_000)).toEqual({
    cpuMs: 62_500,
    memoryBytes: 4_096 * 1_024,
  });
  /* What it took is not forgotten when it is gone. */
  expect(guests.see(table([...OWN]), BEGAN + 90_000)).toEqual({
    cpuMs: 62_500,
    memoryBytes: 0,
  });
});

test('a simulator counts with the processes below it, also those that have ended', () => {
  const guests = meter();
  const simctl = [
    102,
    RUN,
    10,
    '0:00.10',
    '00:05',
    '/Applications/Xcode Beta.app/Contents/Developer/usr/bin/simctl',
  ] as const;
  guests.see(
    table(
      [...OWN],
      [...simctl],
      [400, 1, 100, '0:01.00', '00:05', 'launchd_sim'],
      [401, 400, 200, '0:30.00', '00:05', '/Volumes/Runtime/backboardd'],
      [402, 401, 300, '0:20.00', '00:04', '/Volumes/Runtime/assetsd'],
    ),
    BEGAN + 10_000,
  );
  const use = guests.see(
    table([400, 1, 100, '0:02.00', '00:15', 'launchd_sim']),
    BEGAN + 20_000,
  );
  expect(use).toEqual({ cpuMs: 52_000, memoryBytes: 100 * 1_024 });
});

test('a guest the run did not call for is not its own, and one that ran before counts from the run on', () => {
  const rows = (time: string): [number, number, number, string, string, string][] => [
    [300, 1, 9_000, time, '2-01:00:00', MACHINE],
    [500, 1, 10, '0:00.10', '00:02', '/opt/homebrew/bin/tart'],
  ];
  const stranger = meter();
  stranger.see(table(...rows('60:00.00')), BEGAN + 1_000);
  expect(stranger.see(table(...rows('61:00.00')), BEGAN + 61_000)).toEqual({
    cpuMs: 0,
    memoryBytes: 0,
  });
  /* Its memory was taken before the run asked for any. */
  const user = meter();
  user.see(table(...rows('60:00.00')), BEGAN + 1_000);
  const asks = table([...OWN], ...rows('61:00.00'), [
    103,
    RUN,
    10,
    '0:00.10',
    '00:01',
    '/opt/homebrew/bin/tart',
  ]);
  expect(user.see(asks, BEGAN + 61_000)).toEqual({ cpuMs: 60_000, memoryBytes: 0 });
  /* A simulator is not called for with the command of a virtual machine. */
  const other = meter();
  const simulator = table(
    [...OWN],
    [103, RUN, 10, '0:00.10', '00:01', '/opt/homebrew/bin/tart'],
    [400, 1, 100, '9:00.00', '00:05', 'launchd_sim'],
  );
  expect(other.see(simulator, BEGAN + 10_000).cpuMs).toBe(0);
});

test('what a run spent holds its guests', async () => {
  let time = '1:00.00';
  let reads = 0;
  const run = await startRunMeter({
    unit: null,
    own: false,
    readGuests: async () => {
      reads += 1;
      return table(
        [process.pid, 1, 10, '0:01.00', '10:00', 'bun'],
        [7, process.pid, 1_000, '0:00.10', '00:00', 'tart'],
        [8, 1, 5_000, time, '00:00', MACHINE],
      );
    },
  });
  try {
    await until(() => (run.read()?.cpuMs ?? 0) >= 60_000);
    expect(run.read()?.peakMemoryBytes).toBe(6_000 * 1_024);
    time = '2:00.00';
    const before = reads;
    await until(() => reads > before + 1);
    expect(run.read()?.cpuMs).toBeGreaterThanOrEqual(120_000);
  } finally {
    run.stop();
  }
});
