import { expect, test } from 'bun:test';
import { readFile } from 'node:fs/promises';
import { observeProcessInstance } from 'stitchkit/process';
import { linuxTest } from '../../../../test/fixtures/native-required.ts';
import {
  listProcessIds,
  procStatProcessGroup,
  procStatStartTime,
} from '../src/system/proc-fs.ts';

/** A stat record whose command name holds spaces and parentheses, the case a naive split gets wrong. */
const AWKWARD_NAME_RECORD =
  '4242 (a b) c) S 1 777 777 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 98765 1000 100 18446744073709551615';

test('the command name, whatever it holds, does not shift the fields', () => {
  expect(procStatProcessGroup(AWKWARD_NAME_RECORD)).toBe('777');
  expect(procStatStartTime(AWKWARD_NAME_RECORD)).toBe('98765');
});

linuxTest(
  'on a live process the start time is the lifetime the process reports for itself',
  async () => {
    const record = await readFile('/proc/self/stat', 'utf8');
    const own = await observeProcessInstance(process.pid);
    if (own.state !== 'observed') throw new Error('own lifetime unavailable');
    expect(procStatStartTime(record)).toBe(own.instance.startId);
    expect(procStatProcessGroup(record)).toMatch(/^\d+$/);
  },
);

linuxTest(
  'the process listing is the numeric directories and includes this process',
  async () => {
    const ids = await listProcessIds();
    expect(ids).toContain(String(process.pid));
    expect(ids.every((id) => /^\d+$/.test(id))).toBe(true);
    expect(ids).not.toContain('self');
  },
);
