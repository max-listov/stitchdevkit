import { expect, test } from 'bun:test';
import {
  availableFromVmStat,
  measureAvailableMemory,
} from '../src/system/cgroup-memory.ts';

/*
 * On Darwin `freemem()` counts only free pages — about 100 MiB on a Mac holding 20 GiB of
 * inactive memory — and every check refused a working machine. `vm_stat` is the host's own
 * accounting; the sample below is its real format.
 */

const SAMPLE = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                6728.
Pages active:                            812345.
Pages inactive:                         1312000.
Pages speculative:                         4100.
Pages throttled:                              0.
Pages wired down:                        300123.
Pages purgeable:                           9000.
"Translation faults":                 123456789.
`;

/* Purgeable pages sit on the active and inactive queues already; adding them counts them twice. */
test('vm_stat counts free, inactive and speculative pages at its page size, purgeable once', () => {
  expect(availableFromVmStat(SAMPLE)).toBe((6728 + 1312000 + 4100) * 16384);
});

test('a vm_stat missing a count is no answer', () => {
  expect(availableFromVmStat(SAMPLE.replace(/^Pages speculative:.*$/m, ''))).toBeNull();
  expect(availableFromVmStat(SAMPLE.replace(/page size of \d+ bytes/, ''))).toBeNull();
});

test('Darwin is measured by vm_stat, and an unreadable one is refused rather than guessed', async () => {
  expect(
    await measureAvailableMemory({ platform: 'darwin', vmStat: async () => SAMPLE }),
  ).toBe((6728 + 1312000 + 4100) * 16384);
  await expect(
    measureAvailableMemory({ platform: 'darwin', vmStat: async () => 'nonsense' }),
  ).rejects.toThrow('memory-measurement-unreadable');
});
