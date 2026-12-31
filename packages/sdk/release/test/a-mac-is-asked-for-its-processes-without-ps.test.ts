import { expect, test } from 'bun:test';
import { testRequiring } from '../../../../test/fixtures/native-required.ts';
import {
  decodeShortInfo,
  decodeTaskInfo,
  loadDarwinProcessRows,
} from '../src/system/darwin-process-rows.ts';
import { createGuestMeter } from '../src/system/launchd-guests.ts';
import type { ProcessRow } from '../src/system/process-table.ts';
import { processTreeMemoryBytes } from '../src/system/process-tree-memory.ts';

/*
 * A run, each compiler place and each shard started `ps` once a second. The structures below are written
 * field by field as `<sys/proc_info.h>` lays them out, so a wrong offset reads a neighbour.
 */

const NOW = 1_800_000_000_000;
/** A tick of Apple silicon. */
const APPLE_SILICON = { numer: 125, denom: 3 };
const MIB = 1_048_576;

function structure() {
  const bytes: number[] = [];
  const push = (size: number, value: bigint) => {
    for (let at = 0; at < size; at += 1)
      bytes.push(Number((value >> BigInt(at * 8)) & 0xffn));
  };
  const written = {
    u32: (...values: number[]) => {
      for (const value of values) push(4, BigInt(value));
      return written;
    },
    u64: (...values: number[]) => {
      for (const value of values) push(8, BigInt(value));
      return written;
    },
    text: (value: string, size: number) => {
      const cut = Buffer.from(value).subarray(0, size - 1);
      bytes.push(...cut, ...Array.from({ length: size - cut.length }, () => 0));
      return written;
    },
    end: () => new Uint8Array(bytes),
  };
  return written;
}

function taskInfo(input: { command: string; name: string }): Uint8Array {
  return (
    structure()
      /* flags, status, xstatus, pid, ppid, uid, gid, ruid, rgid, svuid, svgid, reserved */
      .u32(1, 2, 3, 4_242, 100, 501, 20, 501, 20, 501, 20, 0)
      .text(input.command, 16)
      .text(input.name, 32)
      /* nfiles, pgid, pjobc, tdev, tpgid, nice */
      .u32(9, 4_200, 1, 7, 8, 0)
      /* started 90.5 s ago */
      .u64(NOW / 1_000 - 91, 500_000)
      /* virtual, resident, user, system, threads user, threads system */
      .u64(400_000 * MIB, 64 * MIB, 24_000_000, 12_000_000, 5, 6)
      .u32(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12)
      .end()
  );
}

test('what macOS says of a process is read field by field, and its ticks are made milliseconds', () => {
  const bytes = taskInfo({ command: 'bun', name: 'bun' });
  expect(bytes.length).toBe(232);
  expect(decodeTaskInfo(bytes, APPLE_SILICON, NOW)).toEqual({
    pid: 4_242,
    parent: 100,
    group: 4_200,
    isEnded: false,
    memoryBytes: 64 * MIB,
    cpuMs: 1_500,
    runsMs: 90_500,
    startedAt: NOW - 90_500,
    name: 'bun',
    isNameCut: false,
  });
  expect(decodeTaskInfo(bytes, { numer: 1, denom: 1 }, NOW).cpuMs).toBe(36);
});

test('a name the structure has no room for is said to be cut, and a missing one is the command', () => {
  const guest = 'com.apple.Virtualization.VirtualMachine';
  const cut = decodeTaskInfo(
    taskInfo({ command: guest, name: guest }),
    APPLE_SILICON,
    NOW,
  );
  expect(cut.isNameCut).toBeTrue();
  expect(cut.name).not.toBe(guest);
  expect(
    decodeTaskInfo(taskInfo({ command: 'simctl', name: '' }), APPLE_SILICON, NOW).name,
  ).toBe('simctl');
});

test('a process of another account is a link of the tree and nothing measured', async () => {
  const bytes = structure()
    .u32(200, 100, 201, 2)
    .text('sudo', 16)
    .u32(0, 0, 0, 0, 0, 0, 0, 0)
    .end();
  expect(bytes.length).toBe(64);
  const other = decodeShortInfo(bytes);
  expect(other).toEqual({
    pid: 200,
    parent: 100,
    group: 201,
    isEnded: false,
    memoryBytes: null,
    cpuMs: null,
    runsMs: null,
    name: 'sudo',
  });
  const row = (pid: number, parent: number, name: string): ProcessRow => ({
    pid,
    parent,
    memoryBytes: 10,
    cpuMs: 1_000,
    runsMs: 0,
    name,
  });
  const table = new Map(
    [
      row(100, 1, 'bun'),
      other,
      row(201, 200, 'tart'),
      { ...other, pid: 300, parent: 1, name: 'launchd_sim' },
    ].map((one) => [one.pid, one]),
  );
  const sums = await processTreeMemoryBytes(new Set([100]), {
    platform: 'darwin',
    readTable: async () => table,
  });
  expect(sums.get(100)).toBe(20);
  expect(createGuestMeter({ root: 100, startedAt: NOW }).see(table, NOW)).toEqual({
    cpuMs: 0,
    memoryBytes: 0,
  });
});

testRequiring(process.platform === 'darwin' ? null : 'a macOS host')(
  'this Mac names this process, its parent and its memory',
  async () => {
    const rows = (await loadDarwinProcessRows())?.();
    const own = rows?.get(process.pid);
    expect(own?.parent).toBe(process.ppid);
    expect(own?.name).toBe('bun');
    const resident = own?.memoryBytes ?? 0;
    expect(resident).toBeGreaterThan(5 * MIB);
    expect(resident).toBeLessThan(8_192 * MIB);
    const { user, system } = process.cpuUsage();
    expect(own?.cpuMs ?? 0).toBeGreaterThan(0);
    expect(own?.cpuMs ?? 0).toBeLessThanOrEqual((user + system) / 1_000 + 50);
    expect(rows?.get(1)?.name).toBe('launchd');
  },
);
