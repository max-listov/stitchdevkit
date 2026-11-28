import { describe, expect, test } from 'bun:test';
import {
  diskReserveExceeded,
  scratchExceeded,
} from '../src/run/workload/guard-limits.ts';

describe('the scratch budget is a byte count with the megabyte as its unit', () => {
  test('bytes up to the budget are accepted, one byte over is refused with the scratch code', () => {
    expect(scratchExceeded(0, 1)).toBeNull();
    expect(scratchExceeded(1_048_576, 1)).toBeNull();
    expect(scratchExceeded(1_048_577, 1)?.message).toBe('run-workload-scratch-exceeded');
    expect(scratchExceeded(2 * 1_048_576, 2)).toBeNull();
    expect(scratchExceeded(2 * 1_048_576 + 1, 2)?.message).toBe(
      'run-workload-scratch-exceeded',
    );
  });
});

describe('the disk reserve is refused with the numbers that were measured', () => {
  test('free space at or above the reserve is accepted', () => {
    expect(diskReserveExceeded(5_000, 5_000)).toBeNull();
    expect(diskReserveExceeded(5_001, 5_000)).toBeNull();
  });

  test('one byte below the reserve is refused and names both values', () => {
    expect(diskReserveExceeded(4_999, 5_000)?.message).toBe(
      'run-workload-disk-reserve-exceeded: free=4999 B; reserve=5000 B',
    );
  });

  test('no declared reserve refuses nothing, however little is free', () => {
    expect(diskReserveExceeded(0, undefined)).toBeNull();
  });

  test('a declared reserve of zero refuses nothing a filesystem can report', () => {
    expect(diskReserveExceeded(0, 0)).toBeNull();
  });
});
