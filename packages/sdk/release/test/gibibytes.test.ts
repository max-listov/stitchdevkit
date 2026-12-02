import { describe, expect, test } from 'bun:test';
import { formatReleaseSpaceLine } from '../src/runner/local-check.ts';
import { gibibytes, humanBytes } from '../src/terminal/gibibytes.ts';

describe('gibibytes and humanBytes', () => {
  test('formats small candidates below 0.1 GiB in MiB instead of 0.00 GiB', () => {
    expect(gibibytes(4_268_698)).toBe('0.00 GiB');
    expect(humanBytes(4_268_698)).toBe('4.1 MiB');
    expect(humanBytes(100 * 1024 ** 2)).toBe('100.0 MiB');
    expect(humanBytes(107_374_182)).toBe('102.4 MiB');
  });

  test('keeps GiB formatting at and above 0.1 GiB', () => {
    expect(humanBytes(Math.ceil(1024 ** 3 / 10))).toBe('0.10 GiB');
    expect(humanBytes(542_590_692)).toBe('0.51 GiB');
    expect(humanBytes(2 * 1024 ** 3)).toBe('2.00 GiB');
  });

  test('formatReleaseSpaceLine reports MiB for small candidates and GiB for large candidates', () => {
    const smallLine = formatReleaseSpaceLine({
      candidateBytes: 4_268_698,
      projectFloorBytes: null,
      requiredFreeBytes: 4_268_698,
    });
    expect(smallLine).toBe(
      "→ release space: the candidate takes about 4.1 MiB; have at least 4.1 MiB free on the node before releasing, more if the node's profile declares a larger floor",
    );
    expect(smallLine).not.toContain('0.00 GiB');

    const largeLine = formatReleaseSpaceLine({
      candidateBytes: 542_590_692,
      projectFloorBytes: 1024 ** 3,
      requiredFreeBytes: 542_590_692 + 1024 ** 3,
    });
    expect(largeLine).toBe(
      "→ release space: the candidate takes about 0.51 GiB and the project keeps 1.00 GiB free; have at least 1.51 GiB free on the node before releasing, more if the node's profile declares a larger floor",
    );
  });
});
